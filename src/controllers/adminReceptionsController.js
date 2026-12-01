const pool = require("../db/pool");
const { parAdmin, differences } = require("../services/journal");
const { CATALOGUE_STOCK_INITIAL } = require("../utils/stockInitial");
const { UNITES_MESURE } = require("../utils/nomsStock");
const { UNITES_AUTRE } = require("./stockController");

// Correction d'une réception de stock par SEDAP.
//
// Une réception mal saisie fausse deux choses à la fois : le stock
// disponible (l'ouvrier croit avoir de l'aliment qu'il n'a pas, ou
// l'inverse) et les dépenses de la bande. Les deux se réparent ici.
//
// Le stock n'est pas recalculé à partir des réceptions : il est tenu à
// jour ligne à ligne par le contrôleur des réceptions (stockController).
// Corriger une quantité impose donc d'ajuster le stock du même écart,
// sinon les deux divergent définitivement.
//
// Le garde-fou qui compte : on refuse une correction qui rendrait le stock
// négatif. Si 50 sacs ont été reçus et que 30 ont déjà été consommés, on ne
// peut pas ramener la réception à 5.

const CHAMPS = ["quantite_recue", "prix_unitaire", "provenance", "date_reception"];

const LIBELLES = {
  quantite_recue: "Quantité reçue",
  prix_unitaire: "Prix unitaire",
  provenance: "Provenance",
  date_reception: "Date de réception",
};

const DEPUIS_CORPS = {
  quantiteRecue: "quantite_recue",
  prixUnitaire: "prix_unitaire",
  provenance: "provenance",
  dateReception: "date_reception",
};

// PostgreSQL rend les NUMERIC en texte : on les ramène à des nombres
// avant toute comparaison.
function normaliser(ligne) {
  return {
    ...ligne,
    quantite_recue: ligne.quantite_recue === null ? null : Number(ligne.quantite_recue),
    prix_unitaire: ligne.prix_unitaire === null ? null : Number(ligne.prix_unitaire),
  };
}

const vide = (v) => v === null || v === undefined || v === "";

function nombre(v) {
  if (vide(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function texte(v) {
  if (vide(v)) return null;
  const t = String(v).trim();
  return t === "" ? null : t;
}

// PATCH /api/admin/receptions/:id
async function corrigerReception(req, res) {
  const receptionId = Number(req.params.id);
  if (!Number.isInteger(receptionId)) {
    return res.status(400).json({ erreur: "Identifiant de réception invalide." });
  }

  const motif = texte(req.body.motif);
  if (!motif) {
    return res.status(400).json({ erreur: "Indiquez la raison de la correction." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Verrou sur la ligne de stock aussi : deux corrections simultanées sur
    // le même produit se marcheraient dessus dans le calcul de l'écart.
    const { rows } = await client.query(
      `SELECT r.id, r.stock_produit_id, r.source,
              r.unites_recues, r.doses_par_unite,
              ${CHAMPS.map((c) => `r.${c}`).join(", ")},
              sp.nom AS produit_nom, sp.unite, sp.quantite AS stock_actuel,
              sp.poulailler_id
         FROM stock_receptions r
         JOIN stock_produits sp ON sp.id = r.stock_produit_id
        WHERE r.id = $1
          FOR UPDATE OF r, sp`,
      [receptionId]
    );
    const reception = rows[0];
    if (!reception) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Réception introuvable." });
    }

    // Les valeurs par défaut viennent de la ligne NORMALISÉE : sinon le
    // prix resterait en texte (« 420.00 ») d'un côté et deviendrait un
    // nombre de l'autre, et paraîtrait modifié à chaque correction.
    const avant = normaliser(reception);
    const apres = {};
    for (const c of CHAMPS) apres[c] = avant[c];
    for (const [cle, colonne] of Object.entries(DEPUIS_CORPS)) {
      if (!(cle in req.body)) continue;
      const brut = req.body[cle];
      if (colonne === "quantite_recue" || colonne === "prix_unitaire" || colonne === "contenance")
        apres[colonne] = nombre(brut);
      else apres[colonne] = texte(brut);
    }

    for (const [colonne, valeur] of Object.entries(apres)) {
      if (valeur === undefined) {
        await client.query("ROLLBACK");
        return res.status(400).json({ erreur: `${LIBELLES[colonne]} : valeur invalide.` });
      }
    }

    if (apres.quantite_recue === null || apres.quantite_recue <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Quantité reçue : un nombre supérieur à 0 est attendu." });
    }
    if (apres.prix_unitaire !== null && apres.prix_unitaire < 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Prix unitaire : un montant positif est attendu." });
    }
    // Même règle qu'à la saisie (contrainte reception_prix_si_ouvrier) :
    // une réception payée par l'ouvrier porte son prix.
    if (reception.source === "ouvrier" && apres.prix_unitaire === null) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        erreur: "Le prix est obligatoire quand c'est l'ouvrier qui a payé cette réception.",
      });
    }

    // VACCINS : la quantité est en doses, mais la ligne garde aussi le
    // nombre de flacons reçus, et c'est LUI qui s'affiche partout (« 2
    // flacons de 1 000 doses »). Corriger les doses sans recalculer les
    // flacons laissait les deux chiffres se contredire pour toujours :
    // une ligne ramenée à 2 000 doses continuait d'annoncer 2 000
    // flacons (bug relevé le 20 nov. 2026).
    //
    // Un flacon ne se coupe pas en deux — c'est la règle posée pour la
    // vaccination, et elle vaut aussi ici. Une quantité qui ne tombe pas
    // juste est donc refusée, avec les deux valeurs possibles : mieux
    // vaut un refus clair qu'un nombre de flacons inventé.
    const dosesParFlacon =
      reception.doses_par_unite === null ? null : Number(reception.doses_par_unite);
    let flaconsApres = null;
    if (dosesParFlacon) {
      if (apres.quantite_recue % dosesParFlacon !== 0) {
        await client.query("ROLLBACK");
        const bas = Math.floor(apres.quantite_recue / dosesParFlacon);
        const haut = bas + 1;
        return res.status(400).json({
          erreur:
            `${apres.quantite_recue} doses ne font pas un nombre entier de flacons ` +
            `de ${dosesParFlacon} doses. Les valeurs possibles les plus proches sont ` +
            `${bas * dosesParFlacon} doses (${bas} flacon${bas > 1 ? "s" : ""}) ` +
            `et ${haut * dosesParFlacon} doses (${haut} flacon${haut > 1 ? "s" : ""}).`,
        });
      }
      flaconsApres = apres.quantite_recue / dosesParFlacon;
    }

    // L'écart à répercuter sur le stock disponible.
    const ecart = apres.quantite_recue - avant.quantite_recue;
    const stockApres = Number(reception.stock_actuel) + ecart;
    if (stockApres < 0) {
      await client.query("ROLLBACK");
      const consomme = Number(reception.quantite_recue) - Number(reception.stock_actuel);
      return res.status(409).json({
        erreur:
          `Impossible : il ne reste que ${Number(reception.stock_actuel)} ${reception.unite} ` +
          `de ${reception.produit_nom} en stock. Ramener cette réception à ` +
          `${apres.quantite_recue} donnerait un stock négatif ` +
          `(environ ${consomme} ${reception.unite} ont déjà été utilisés).`,
      });
    }

    const diff = differences(avant, apres, CHAMPS);
    if (Object.keys(diff).length === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Aucune modification : les valeurs sont identiques." });
    }

    await client.query(
      `UPDATE stock_receptions
          SET quantite_recue = $2, prix_unitaire = $3, provenance = $4,
              date_reception = coalesce($5::timestamptz, date_reception),
              unites_recues = coalesce($6, unites_recues)
        WHERE id = $1`,
      [
        receptionId,
        apres.quantite_recue,
        apres.prix_unitaire,
        apres.provenance,
        apres.date_reception,
        flaconsApres,
      ]
    );

    if (ecart !== 0) {
      await client.query("UPDATE stock_produits SET quantite = quantite + $1 WHERE id = $2", [
        ecart,
        reception.stock_produit_id,
      ]);
    }

    await client.query("COMMIT");

    // La bande concernée : la vue receptions_ferme la déduit de la date.
    // Sans elle, la correction n'apparaîtrait ni dans le journal de la
    // bande ni chez le propriétaire.
    const { rows: rattachement } = await pool.query(
      "SELECT bande_id FROM receptions_ferme WHERE origine = 'produit' AND id = $1",
      [receptionId]
    );

    parAdmin(req, {
      action: "reception_corrigee",
      cibleType: "reception",
      cibleId: receptionId,
      poulaillerId: reception.poulailler_id,
      bandeId: rattachement[0]?.bande_id ?? undefined,
      details: {
        motif,
        produit: reception.produit_nom,
        stockAjuste: ecart === 0 ? null : { ecart, unite: reception.unite, apres: stockApres },
        champs: Object.fromEntries(
          Object.entries(diff).map(([colonne, valeurs]) => [
            colonne,
            { libelle: LIBELLES[colonne], ...valeurs },
          ])
        ),
      },
    });

    res.json({
      id: receptionId,
      corrections: Object.keys(diff).length,
      stock: { produit: reception.produit_nom, unite: reception.unite, quantite: stockApres },
      message:
        ecart === 0
          ? null
          : `Stock de ${reception.produit_nom} ajusté de ${ecart > 0 ? "+" : ""}${ecart} ` +
            `${reception.unite} : il est maintenant de ${stockApres} ${reception.unite}.`,
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    console.error("Erreur correction réception :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

// ------------------------------------------------ les « autres produits »
//
// Même besoin, autre forme. Un « autre produit » (nom libre, saisi par le
// responsable quand le produit n'est pas au catalogue) vit dans UNE seule
// ligne qui porte à la fois ce qui a été reçu (quantite_recue) et ce qu'il
// en reste (quantite) — il n'y a pas de table de stock séparée. L'écart
// d'une correction se répercute donc sur la même ligne.
//
// Le nom est modifiable ici, et c'est voulu : c'est du texte libre, donc
// la première chose à se tromper. « Norflo » saisi à la va-vite devient un
// produit que le propriétaire ne reconnaît pas sur sa facture.
//
// Fonction distincte de corrigerReception plutôt que des conditions
// greffées dedans : la correction du catalogue fonctionne, et la rendre
// double rendrait les deux plus fragiles pour personne.

// `unite` et `contenance` y entrent le 30 nov. 2026 : les lignes saisies
// avant décembre n'en ont pas, et personne d'autre que SEDAP ne peut les
// leur donner — le responsable est passé à autre chose depuis longtemps.
const CHAMPS_AUTRE = [
  "nom",
  "quantite_recue",
  "prix_unitaire",
  "date_reception",
  "unite",
  "contenance",
];

const LIBELLES_AUTRE = {
  nom: "Nom du produit",
  quantite_recue: "Quantité reçue",
  prix_unitaire: "Prix unitaire",
  date_reception: "Date de réception",
  unite: "Unité",
  contenance: "Contenance",
};

const DEPUIS_CORPS_AUTRE = {
  nom: "nom",
  quantiteRecue: "quantite_recue",
  prixUnitaire: "prix_unitaire",
  unite: "unite",
  contenance: "contenance",
  dateReception: "date_reception",
};

// PATCH /api/admin/receptions/autre/:id
async function corrigerAutreProduit(req, res) {
  const receptionId = Number(req.params.id);
  if (!Number.isInteger(receptionId)) {
    return res.status(400).json({ erreur: "Identifiant de réception invalide." });
  }

  const motif = texte(req.body.motif);
  if (!motif) {
    return res.status(400).json({ erreur: "Indiquez la raison de la correction." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT id, poulailler_id, source, quantite AS reste,
              ${CHAMPS_AUTRE.join(", ")}
         FROM stock_autres_produits
        WHERE id = $1
          FOR UPDATE`,
      [receptionId]
    );
    const reception = rows[0];
    if (!reception) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Réception introuvable." });
    }

    const avant = {
      ...reception,
      quantite_recue: reception.quantite_recue === null ? null : Number(reception.quantite_recue),
      prix_unitaire: reception.prix_unitaire === null ? null : Number(reception.prix_unitaire),
    };

    const apres = {};
    for (const c of CHAMPS_AUTRE) apres[c] = avant[c];
    for (const [cle, colonne] of Object.entries(DEPUIS_CORPS_AUTRE)) {
      if (!(cle in req.body)) continue;
      const brut = req.body[cle];
      if (colonne === "quantite_recue" || colonne === "prix_unitaire" || colonne === "contenance")
        apres[colonne] = nombre(brut);
      else apres[colonne] = texte(brut);
    }

    for (const [colonne, valeur] of Object.entries(apres)) {
      if (valeur === undefined) {
        await client.query("ROLLBACK");
        return res.status(400).json({ erreur: `${LIBELLES_AUTRE[colonne]} : valeur invalide.` });
      }
    }

    if (!apres.nom) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Nom du produit : un nom est attendu." });
    }
    if (apres.unite !== null && !UNITES_AUTRE.includes(apres.unite)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Unité : valeur inconnue." });
    }
    // Une contenance sans mesure ne veut rien dire — « 500 sachets de
    // sachet » — et une mesure sans contenance ramène la confusion qu'on
    // vient de corriger : la quantité redeviendrait une mesure.
    if (apres.contenance !== null && !UNITES_MESURE.has(apres.unite)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        erreur: "Contenance : elle ne s'applique qu'à une mesure (ml, L, kg, g).",
      });
    }
    // Seulement quand la correction touche l'un des deux : une ligne
    // ancienne porte parfois une mesure sans contenance, et corriger son
    // nom ne doit pas buter là-dessus.
    const toucheFormat = "unite" in req.body || "contenance" in req.body;
    if (toucheFormat && UNITES_MESURE.has(apres.unite) && !(apres.contenance > 0)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        erreur:
          "Contenance : indiquez ce que contient UN contenant. " +
          "Sans elle, la quantité serait prise pour une mesure.",
      });
    }
    if (apres.quantite_recue === null || apres.quantite_recue <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Quantité reçue : un nombre supérieur à 0 est attendu." });
    }
    if (apres.prix_unitaire !== null && apres.prix_unitaire < 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Prix unitaire : un montant positif est attendu." });
    }
    // Même règle qu'à la saisie (contrainte autre_prix_si_ouvrier).
    if (reception.source === "ouvrier" && apres.prix_unitaire === null) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        erreur: "Le prix est obligatoire quand c'est l'ouvrier qui a payé cette réception.",
      });
    }

    // L'écart se répercute sur ce qu'il reste. Même garde-fou que pour le
    // catalogue : on refuse une correction qui rendrait le stock négatif.
    const ecart = apres.quantite_recue - avant.quantite_recue;
    const resteApres = Number(reception.reste) + ecart;
    if (resteApres < 0) {
      await client.query("ROLLBACK");
      const consomme = Number(avant.quantite_recue) - Number(reception.reste);
      return res.status(409).json({
        erreur:
          `Impossible : ${consomme} ${consomme > 1 ? "unités ont" : "unité a"} déjà été ` +
          `utilisée${consomme > 1 ? "s" : ""} sur cette réception de ${avant.nom}. ` +
          `La ramener à ${apres.quantite_recue} donnerait un stock négatif.`,
      });
    }

    const diff = differences(avant, apres, CHAMPS_AUTRE);
    if (Object.keys(diff).length === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Aucune modification : les valeurs sont identiques." });
    }

    await client.query(
      `UPDATE stock_autres_produits
          SET nom = $2, quantite_recue = $3, prix_unitaire = $4,
              quantite = quantite + $5,
              date_reception = coalesce($6::timestamptz, date_reception),
              unite = $7, contenance = $8
        WHERE id = $1`,
      [
        receptionId,
        apres.nom,
        apres.quantite_recue,
        apres.prix_unitaire,
        ecart,
        apres.date_reception,
        apres.unite,
        apres.contenance,
      ]
    );

    await client.query("COMMIT");

    const { rows: rattachement } = await pool.query(
      "SELECT bande_id FROM receptions_ferme WHERE origine = 'autre' AND id = $1",
      [receptionId]
    );

    parAdmin(req, {
      action: "reception_corrigee",
      cibleType: "reception",
      cibleId: receptionId,
      poulaillerId: reception.poulailler_id,
      bandeId: rattachement[0]?.bande_id ?? undefined,
      details: {
        motif,
        produit: avant.nom,
        stockAjuste: ecart === 0 ? null : { ecart, unite: "unités", apres: resteApres },
        champs: Object.fromEntries(
          Object.entries(diff).map(([colonne, valeurs]) => [
            colonne,
            { libelle: LIBELLES_AUTRE[colonne], ...valeurs },
          ])
        ),
      },
    });

    res.json({
      id: receptionId,
      corrections: Object.keys(diff).length,
      stock: { produit: apres.nom, unite: "unités", quantite: resteApres },
      message:
        ecart === 0
          ? null
          : `Stock de ${apres.nom} ajusté de ${ecart > 0 ? "+" : ""}${ecart} unités : ` +
            `il en reste maintenant ${resteApres}.`,
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    console.error("Erreur correction autre produit :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

// ------------------------------------- changer le produit d'une réception
//
// LE CAS RÉEL (relevé le 25 nov. 2026). Le responsable a reçu 1 500 kg
// d'aliment croissance et les a enregistrés en démarrage. Rien dans
// l'écran de correction ne permettait de réparer ça : la quantité, le
// prix, la provenance et la date se corrigent, mais le TYPE d'aliment
// n'est pas un champ de la réception — « Démarrage » et « Croissance »
// sont deux lignes de stock différentes. Corriger revenait donc à vider
// une ligne et remplir l'autre, ce que personne ne pouvait faire.
//
// Déplacer une réception, c'est donc retirer sa quantité du produit où
// elle était rangée et l'ajouter à celui où elle aurait dû l'être. Le
// prix, la date et la provenance suivent sans changer : c'est la même
// livraison, seulement rangée ailleurs.
//
// LE GARDE-FOU. Si l'aliment a déjà été distribué depuis la mauvaise
// ligne, la retirer rendrait ce stock négatif. On refuse, en disant quoi
// corriger d'abord — les saisies d'alimentation décrémentent elles aussi
// la ligne que le responsable a choisie, et elles se corrigent ailleurs.
//
// LES VACCINS EN SONT EXCLUS, volontairement : leur quantité est en doses
// et la ligne garde le nombre de flacons et le format du flacon. Déplacer
// 4 000 doses de Gumboro L vers Lasota donnerait des flacons qui ne
// correspondent à rien. Pour un vaccin, la réception se supprime et se
// ressaisit.

// PATCH /api/admin/receptions/:id/produit
async function deplacerReception(req, res) {
  const receptionId = Number(req.params.id);
  if (!Number.isInteger(receptionId)) {
    return res.status(400).json({ erreur: "Identifiant de réception invalide." });
  }

  const motif = texte(req.body.motif);
  if (!motif) {
    return res.status(400).json({ erreur: "Indiquez la raison de la correction." });
  }

  const varianteCible = texte(req.body.varianteId);
  if (!varianteCible) {
    return res.status(400).json({ erreur: "Indiquez le produit vers lequel déplacer la réception." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT r.id, r.quantite_recue, r.prix_unitaire, r.date_reception,
              sp.id AS source_id, sp.produit_id, sp.variante_id,
              sp.nom AS source_nom, sp.unite, sp.quantite AS source_stock,
              sp.poulailler_id
         FROM stock_receptions r
         JOIN stock_produits sp ON sp.id = r.stock_produit_id
        WHERE r.id = $1
          FOR UPDATE OF r, sp`,
      [receptionId]
    );
    const reception = rows[0];
    if (!reception) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Réception introuvable." });
    }

    if (reception.produit_id === "vaccin") {
      await client.query("ROLLBACK");
      return res.status(409).json({
        erreur:
          "Un vaccin ne se déplace pas d'une variété à l'autre : la ligne porte le nombre " +
          "de flacons et le format du flacon, qui ne valent que pour ce vaccin-là. " +
          "Supprimez cette réception et faites-la ressaisir.",
      });
    }

    if (varianteCible === reception.variante_id) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        erreur: `Cette réception est déjà rangée dans ${reception.source_nom}.`,
      });
    }

    const cible = CATALOGUE_STOCK_INITIAL.find(
      (p) => p.produitId === reception.produit_id && p.varianteId === varianteCible
    );
    if (!cible) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        erreur: "Ce produit n'existe pas dans cette catégorie de stock.",
      });
    }

    const quantite = Number(reception.quantite_recue);
    const sourceApres = Number(reception.source_stock) - quantite;
    if (sourceApres < 0) {
      await client.query("ROLLBACK");
      const consomme = quantite - Number(reception.source_stock);
      return res.status(409).json({
        code: "stock_insuffisant",
        erreur:
          `Impossible : il ne reste que ${Number(reception.source_stock)} ${reception.unite} ` +
          `de ${reception.source_nom}, et cette réception en apporte ${quantite}. ` +
          `Environ ${consomme} ${reception.unite} ont déjà été distribués depuis ` +
          `${reception.source_nom} : corrigez d'abord ces saisies d'alimentation, ` +
          `puis revenez déplacer la réception.`,
      });
    }

    // La ligne cible existe presque toujours — tout poulailler reçoit les
    // seize lignes du catalogue à sa création — mais un poulailler ancien
    // peut en manquer une. On la crée à 0 plutôt que d'échouer.
    await client.query(
      `INSERT INTO stock_produits (poulailler_id, produit_id, variante_id, nom, unite, quantite)
       VALUES ($1, $2, $3, $4, $5, 0)
       ON CONFLICT (poulailler_id, produit_id, variante_id) DO NOTHING`,
      [reception.poulailler_id, cible.produitId, cible.varianteId, cible.nom, cible.unite]
    );

    const { rows: cibles } = await client.query(
      `SELECT id, nom, unite, quantite FROM stock_produits
        WHERE poulailler_id = $1 AND produit_id = $2 AND variante_id = $3
          FOR UPDATE`,
      [reception.poulailler_id, cible.produitId, cible.varianteId]
    );
    const ligneCible = cibles[0];

    await client.query("UPDATE stock_produits SET quantite = quantite - $1 WHERE id = $2", [
      quantite,
      reception.source_id,
    ]);
    await client.query("UPDATE stock_produits SET quantite = quantite + $1 WHERE id = $2", [
      quantite,
      ligneCible.id,
    ]);
    await client.query("UPDATE stock_receptions SET stock_produit_id = $2 WHERE id = $1", [
      receptionId,
      ligneCible.id,
    ]);

    await client.query("COMMIT");

    const { rows: rattachement } = await pool.query(
      "SELECT bande_id FROM receptions_ferme WHERE origine = 'produit' AND id = $1",
      [receptionId]
    );

    parAdmin(req, {
      action: "reception_deplacee",
      cibleType: "reception",
      cibleId: receptionId,
      poulaillerId: reception.poulailler_id,
      bandeId: rattachement[0]?.bande_id ?? undefined,
      details: {
        motif,
        quantite,
        unite: reception.unite,
        de: reception.source_nom,
        vers: ligneCible.nom,
        stockApres: {
          [reception.source_nom]: sourceApres,
          [ligneCible.nom]: Number(ligneCible.quantite) + quantite,
        },
      },
    });

    res.json({
      id: receptionId,
      de: reception.source_nom,
      vers: ligneCible.nom,
      message:
        `${quantite} ${reception.unite} déplacés de ${reception.source_nom} vers ` +
        `${ligneCible.nom}. Il reste ${sourceApres} ${reception.unite} en ` +
        `${reception.source_nom} et ${Number(ligneCible.quantite) + quantite} en ${ligneCible.nom}.`,
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    console.error("Erreur déplacement réception :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

// ------------------------------------------- supprimer une réception
//
// Une réception qui n'aurait jamais dû exister — saisie deux fois, saisie
// sur le mauvais poulailler, livraison annulée. La corriger à zéro n'est
// pas permis (la quantité doit être supérieure à 0), et jusqu'ici rien ne
// permettait de l'effacer : la ligne restait dans les dépenses de la
// bande et son stock fantôme avec elle.
//
// Ce qui part avec elle : sa quantité, retirée du stock. Le garde-fou est
// le même que pour une correction à la baisse — si le produit a déjà été
// consommé, le stock deviendrait négatif et on refuse.
//
// Rien n'est perdu : le journal garde la ligne entière, de sorte qu'une
// suppression faite par erreur se ressaisit à l'identique.

// DELETE /api/admin/receptions/:id
async function supprimerReception(req, res) {
  const receptionId = Number(req.params.id);
  if (!Number.isInteger(receptionId)) {
    return res.status(400).json({ erreur: "Identifiant de réception invalide." });
  }

  const motif = texte(req.body.motif);
  if (!motif) {
    return res.status(400).json({ erreur: "Indiquez la raison de la suppression." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT r.id, r.quantite_recue, r.prix_unitaire, r.provenance, r.date_reception,
              r.source, r.unites_recues, r.doses_par_unite,
              sp.id AS stock_id, sp.nom AS produit_nom, sp.unite,
              sp.quantite AS stock_actuel, sp.poulailler_id
         FROM stock_receptions r
         JOIN stock_produits sp ON sp.id = r.stock_produit_id
        WHERE r.id = $1
          FOR UPDATE OF r, sp`,
      [receptionId]
    );
    const reception = rows[0];
    if (!reception) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Réception introuvable." });
    }

    const quantite = Number(reception.quantite_recue);
    const stockApres = Number(reception.stock_actuel) - quantite;
    if (stockApres < 0) {
      await client.query("ROLLBACK");
      const consomme = quantite - Number(reception.stock_actuel);
      return res.status(409).json({
        code: "stock_insuffisant",
        erreur:
          `Impossible : il ne reste que ${Number(reception.stock_actuel)} ${reception.unite} ` +
          `de ${reception.produit_nom} en stock, et cette réception en apporte ${quantite}. ` +
          `Environ ${consomme} ${reception.unite} ont déjà été utilisés. ` +
          `Corrigez la quantité plutôt que de supprimer la ligne.`,
      });
    }

    // Avant de supprimer : la bande, que la vue déduit de la date. Après,
    // la réception n'existe plus et le rattachement serait introuvable.
    const { rows: rattachement } = await client.query(
      "SELECT bande_id FROM receptions_ferme WHERE origine = 'produit' AND id = $1",
      [receptionId]
    );

    await client.query("DELETE FROM stock_receptions WHERE id = $1", [receptionId]);
    await client.query("UPDATE stock_produits SET quantite = quantite - $1 WHERE id = $2", [
      quantite,
      reception.stock_id,
    ]);

    await client.query("COMMIT");

    parAdmin(req, {
      action: "reception_supprimee",
      cibleType: "reception",
      cibleId: receptionId,
      poulaillerId: reception.poulailler_id,
      bandeId: rattachement[0]?.bande_id ?? undefined,
      details: {
        motif,
        produit: reception.produit_nom,
        // La ligne entière, pour qu'une suppression par erreur se
        // ressaisisse à l'identique.
        supprimee: {
          quantiteRecue: quantite,
          unite: reception.unite,
          prixUnitaire: reception.prix_unitaire === null ? null : Number(reception.prix_unitaire),
          provenance: reception.provenance,
          dateReception: reception.date_reception,
          source: reception.source,
          unitesRecues: reception.unites_recues === null ? null : Number(reception.unites_recues),
          dosesParUnite:
            reception.doses_par_unite === null ? null : Number(reception.doses_par_unite),
        },
        stockApres,
      },
    });

    res.json({
      id: receptionId,
      message:
        `Réception supprimée. Le stock de ${reception.produit_nom} passe de ` +
        `${Number(reception.stock_actuel)} à ${stockApres} ${reception.unite}.`,
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    console.error("Erreur suppression réception :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

// DELETE /api/admin/receptions/autre/:id
//
// Un « autre produit » porte dans la même ligne ce qui a été reçu et ce
// qu'il en reste : le supprimer efface les deux d'un coup. Le garde-fou
// porte donc sur ce qui a été consommé, pas sur un stock séparé.
async function supprimerAutreProduit(req, res) {
  const receptionId = Number(req.params.id);
  if (!Number.isInteger(receptionId)) {
    return res.status(400).json({ erreur: "Identifiant de réception invalide." });
  }

  const motif = texte(req.body.motif);
  if (!motif) {
    return res.status(400).json({ erreur: "Indiquez la raison de la suppression." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT id, poulailler_id, nom, quantite, quantite_recue, prix_unitaire, date_reception
         FROM stock_autres_produits
        WHERE id = $1
          FOR UPDATE`,
      [receptionId]
    );
    const produit = rows[0];
    if (!produit) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Produit introuvable." });
    }

    // Supprimer une ligne dont une partie a servi effacerait une
    // consommation réelle : produits_utilises y fait référence.
    const { rows: usages } = await client.query(
      "SELECT count(*)::int AS n FROM produits_utilises WHERE stock_autre_produit_id = $1",
      [receptionId]
    );
    if (usages[0].n > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        code: "deja_utilise",
        erreur:
          `Impossible : ${produit.nom} a déjà été utilisé ${usages[0].n} fois sur une bande. ` +
          `Corrigez la quantité ou le nom plutôt que de supprimer la ligne.`,
      });
    }

    await client.query("DELETE FROM stock_autres_produits WHERE id = $1", [receptionId]);

    await client.query("COMMIT");

    parAdmin(req, {
      action: "reception_supprimee",
      cibleType: "reception_autre",
      cibleId: receptionId,
      poulaillerId: produit.poulailler_id,
      details: {
        motif,
        produit: produit.nom,
        supprimee: {
          nom: produit.nom,
          quantiteRecue:
            produit.quantite_recue === null ? null : Number(produit.quantite_recue),
          prixUnitaire: produit.prix_unitaire === null ? null : Number(produit.prix_unitaire),
          dateReception: produit.date_reception,
        },
      },
    });

    res.json({ id: receptionId, message: `${produit.nom} supprimé du stock.` });
  } catch (erreur) {
    await client.query("ROLLBACK");
    console.error("Erreur suppression autre produit :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

module.exports = {
  corrigerReception,
  corrigerAutreProduit,
  deplacerReception,
  supprimerReception,
  supprimerAutreProduit,
  LIBELLES_RECEPTION: LIBELLES,
  LIBELLES_RECEPTION_AUTRE: LIBELLES_AUTRE,
};
