const pool = require("../db/pool");
const { NOMS_AMBIGUS } = require("../utils/nomsStock");
const { parProprietaire } = require("../services/journal");

// Réceptions de stock vues par le propriétaire.
//
// L'ouvrier déclare chaque réception en indiquant qui l'a payée. Quand c'est
// le propriétaire qui a commandé et réglé chez le fournisseur, l'ouvrier ne
// saisit que la quantité reçue : le prix manque, et c'est au propriétaire de
// le compléter ici — comme il chiffre les sujets partis en ramassage.
//
// Le rattachement d'une réception à une bande se fait par date (vue
// receptions_ferme), jamais recalculé ici.

// 'poussins' : les poussins d'une bande, identifiés par la bande (019).
const ORIGINES = { produit: "stock_receptions", autre: "stock_autres_produits", poussins: "bandes" };

const LIBELLE_POSTE = {
  poussins: "Poussins",
  aliment: "Aliment",
  gaz: "Gaz",
  litiere: "Litière",
  vitamines: "Vitamines",
  antistress: "Antistress",
  vaccin: "Médicaments & vaccins",
  autres: "Autres produits",
};

// L'aliment est suivi en kg dans le stock, mais il s'achète au sac : le
// propriétaire connaît le prix du SAC, pas celui du kg. On lui présente donc
// l'aliment en sacs, et on reconvertit en kg le prix qu'il saisit. Sans ça,
// il tape le prix du sac là où la base attend celui du kg : dépense × 50.
// Même poids que l'appli ouvrier (règle CDC ouvrier VII : 1 sac = 50 kg).
const POIDS_SAC_KG = 50;
const enSacs = (ligne) => ligne.origine === "produit" && ligne.poste === "aliment";

// Même raison pour les vaccins : le stock est en doses, mais on achète des
// flacons de 500 ou 1 000 doses. Sans cette conversion, le propriétaire
// taperait le prix d'un flacon là où la base attend celui d'une dose, et la
// dépense serait multipliée par mille.
const dosesParFlacon = (ligne) =>
  ligne.origine === "produit" && ligne.doses_par_unite ? Number(ligne.doses_par_unite) : null;

/**
 * Le nom tel que le propriétaire doit le lire.
 *
 * La famille n'est ajoutée que lorsqu'elle est nécessaire : « Croissance »
 * ou « Balle de riz » se suffisent, et les préfixer de « Aliment · » ou
 * « Litière · » ne ferait qu'allonger une ligne déjà serrée sur un
 * téléphone.
 */
function nomAffiche(ligne, libelle) {
  // Un « autre produit » photographié n'a pas encore de nom : c'est au
  // propriétaire de le lui donner, et la phrase doit le lui dire.
  if (ligne.origine === "autre" && !ligne.nom) return "Produit à nommer";
  if (ligne.origine !== "produit") return ligne.nom;
  return NOMS_AMBIGUS.has(ligne.nom) ? `${libelle} · ${ligne.nom}` : ligne.nom;
}

async function poulaillerAutorise(poulaillerId, proprietaireId) {
  const { rows } = await pool.query(
    `SELECT pl.id, pl.nom
       FROM poulaillers pl
       JOIN fermes f ON f.id = pl.ferme_id
      WHERE pl.id = $1 AND f.proprietaire_id = $2`,
    [poulaillerId, proprietaireId]
  );
  return rows[0] ?? null;
}

function enveloppe(ligne) {
  const prixBase = ligne.prix_unitaire === null ? null : Number(ligne.prix_unitaire);
  const sacs = enSacs(ligne);
  const doses = dosesParFlacon(ligne);

  // Combien d'unités de stock dans ce que le propriétaire a acheté : 50 kg
  // par sac, 1 000 doses par flacon, 1 partout ailleurs.
  const parAchat = sacs ? POIDS_SAC_KG : (doses ?? 1);

  // Le montant ne change pas : seule l'unité d'affichage change.
  const montant = prixBase === null ? null : Number(ligne.quantite) * prixBase;
  const quantite = Number(ligne.quantite) / parAchat;
  const prix = prixBase === null ? null : prixBase * parAchat;

  const libelle = LIBELLE_POSTE[ligne.poste] ?? ligne.poste;

  return {
    origine: ligne.origine,
    id: ligne.id,
    poste: ligne.poste,
    libelle,
    nom: ligne.nom,
    // Ce que l'écran doit afficher : le nom seul quand il suffit, précédé
    // de sa famille quand il est ambigu.
    nomAffiche: nomAffiche(ligne, libelle),
    unite: sacs ? "sacs" : doses ? "flacons" : ligne.unite,
    // Unité du prix saisi : « Fcfa / sac de 50 kg », « Fcfa / flacon de
    // 1 000 doses ». C'est ce que le propriétaire a sous les yeux sur sa
    // facture ; lui demander un prix à la dose serait absurde.
    unitePrix: sacs
      ? `sac de ${POIDS_SAC_KG} kg`
      : doses
        ? `flacon de ${doses} doses`
        : ligne.origine === "poussins" ? "poussin" : ligne.unite,
    quantite,
    prixUnitaire: prix,
    montant,
    provenance: ligne.provenance,
    date: ligne.date_reception,
    payePar: ligne.source,
    bandeId: ligne.bande_id,
    bandeNumero: ligne.bande_numero,
    prixManquant: prix === null,
    // La photo prise par le responsable, et le fait qu'il reste à nommer.
    // Les deux sont indépendants du prix : quand c'est l'ouvrier qui a
    // payé, le prix est déjà là et le propriétaire ne viendrait jamais
    // sur cet écran — le produit resterait sans nom pour toujours.
    photoUrl: ligne.photo_url ?? null,
    nomManquant: ligne.origine === "autre" && !ligne.nom,
  };
}

/**
 * Les poulaillers où il reste des prix à renseigner (demande Ndeye,
 * 16 déc. 2026).
 *
 * Le raccourci de l'accueil ouvrait la liste de TOUS les poulaillers, et
 * le propriétaire en ouvrait trois pour découvrir qu'il n'y avait rien à
 * y faire. Un raccourci qui fait perdre du temps ne sert à rien : celui-ci
 * ne montre que les poulaillers qui attendent vraiment quelque chose.
 *
 * Même définition que l'alerte « À chiffrer » : une réception sans prix
 * unitaire, quelle qu'en soit l'origine.
 */
async function receptionsAChiffrer(req, res) {
  try {
    const { rows } = await pool.query(
      `SELECT pl.id, pl.nom,
              count(*) AS nombre,
              min(r.date_reception) AS plus_ancienne
         FROM receptions_ferme r
         JOIN poulaillers pl ON pl.id = r.poulailler_id
         JOIN fermes f ON f.id = pl.ferme_id
        WHERE f.proprietaire_id = $1 AND r.prix_unitaire IS NULL
        GROUP BY pl.id, pl.nom
        ORDER BY min(r.date_reception)`,
      [req.utilisateur.id]
    );

    res.json(
      rows.map((p) => ({
        poulaillerId: p.id,
        poulailler: p.nom,
        nombre: Number(p.nombre),
        plusAncienne: p.plus_ancienne,
      }))
    );
  } catch (erreur) {
    console.error("Erreur réceptions à chiffrer :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// ------------------------------------------------------ le registre

// Toutes les réceptions d'un poulailler, de la plus récente à la plus
// ancienne. Le filtre ?bande=ID limite à une bande, pour l'ouvrir depuis un
// bilan ; sans filtre, on voit aussi les réceptions faites entre deux bandes,
// qui n'apparaissent dans aucun bilan.
async function registreReceptions(req, res) {
  const { poulaillerId } = req.params;
  const { bande } = req.query;

  try {
    const poulailler = await poulaillerAutorise(poulaillerId, req.utilisateur.id);
    if (!poulailler) {
      return res.status(404).json({ erreur: "Poulailler introuvable." });
    }

    const { rows } = await pool.query(
      // La jointure rapporte la contenance des flacons : le stock des
      // vaccins est en doses, mais le propriétaire a payé des flacons.
      `SELECT r.*, b.numero AS bande_numero, sr.doses_par_unite
         FROM receptions_ferme r
         LEFT JOIN bandes b ON b.id = r.bande_id
         LEFT JOIN stock_receptions sr
           ON sr.id = r.id AND r.origine = 'produit'
        WHERE r.poulailler_id = $1
          AND ($2::int IS NULL OR r.bande_id = $2)
        ORDER BY r.date_reception DESC`,
      [poulaillerId, bande ? Number(bande) : null]
    );

    const receptions = rows.map(enveloppe);
    const sansPrix = receptions.filter((r) => r.prixManquant);
    const sansNom = receptions.filter((r) => r.nomManquant);

    res.json({
      poulailler: { id: poulailler.id, nom: poulailler.nom },
      receptions,
      totaux: {
        nombre: receptions.length,
        // Ce que le propriétaire a réellement déboursé : les achats de
        // l'ouvrier lui sont remboursés, mais ce sont deux flux distincts.
        depenseConnue: receptions.reduce((t, r) => t + (r.montant ?? 0), 0),
        sansPrix: sansPrix.length,
        // Compté à part du prix : un produit photographié dont l'ouvrier a
        // déjà payé le prix n'apparaît dans aucun décompte « sans prix »,
        // et resterait invisible si on ne comptait que celui-là.
        sansNom: sansNom.length,
      },
    });
  } catch (erreur) {
    console.error("Erreur registre des réceptions :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// -------------------------------------------- renseigner un prix manquant

async function renseignerPrix(req, res) {
  const { origine, receptionId } = req.params;
  // Prix tel que le propriétaire le connaît : au sac pour l'aliment (voir
  // POIDS_SAC_KG), à l'unité du stock pour le reste.
  const { prixUnitaire } = req.body;
  // Poussins payés par le propriétaire : l'ouvrier n'a saisi ni le prix ni la
  // provenance (le couvoir), c'est donc au propriétaire de donner les deux.
  const provenance = String(req.body.provenance ?? "").trim() || null;

  const table = ORIGINES[origine];
  if (!table) {
    return res.status(400).json({ erreur: "Type de réception inconnu." });
  }
  if (prixUnitaire == null || Number.isNaN(Number(prixUnitaire)) || Number(prixUnitaire) <= 0) {
    return res.status(400).json({ erreur: "Prix unitaire invalide." });
  }
  if (origine === "poussins" && !provenance) {
    return res.status(400).json({ erreur: "Indiquez la provenance des poussins." });
  }

  // Le poulailler doit être à lui, et le prix doit encore manquer : un prix
  // déjà saisi par l'ouvrier ne se corrige pas depuis cet écran, sans quoi
  // une dépense pourrait changer après coup sans trace.
  const REQUETES = {
    produit: `UPDATE stock_receptions r
            SET prix_unitaire = $1::numeric
                  / CASE
                      WHEN sp.produit_id = 'aliment' THEN ${POIDS_SAC_KG}
                      WHEN r.doses_par_unite IS NOT NULL THEN r.doses_par_unite
                      ELSE 1
                    END
          FROM stock_produits sp, poulaillers pl, fermes f
          WHERE r.id = $2
            AND sp.id = r.stock_produit_id
            AND pl.id = sp.poulailler_id
            AND f.id = pl.ferme_id
            AND f.proprietaire_id = $3
            AND r.prix_unitaire IS NULL
          RETURNING r.id, sp.poulailler_id, sp.nom AS produit, sp.unite,
                    (sp.produit_id = 'aliment') AS en_sacs, r.doses_par_unite,
                    r.quantite_recue AS quantite, r.date_reception`,
    autre: `UPDATE stock_autres_produits r
            SET prix_unitaire = $1
          FROM poulaillers pl, fermes f
          WHERE r.id = $2
            AND pl.id = r.poulailler_id
            AND f.id = pl.ferme_id
            AND f.proprietaire_id = $3
            AND r.prix_unitaire IS NULL
          RETURNING r.id, r.poulailler_id, r.nom AS produit, 'unités' AS unite,
                    false AS en_sacs,
                    -- quantite_recue, pas quantite : la seconde est le stock
                    -- restant, qui baisse à chaque usage (migration 034).
                    -- C'est elle qui renvoyait 0 et faisait « Total : 0 ».
                    r.quantite_recue AS quantite, r.date_reception`,
    poussins: `UPDATE bandes r
            SET prix_unitaire_poussin = $1, provenance = $4
          FROM poulaillers pl, fermes f
          WHERE r.id = $2
            AND pl.id = r.poulailler_id
            AND f.id = pl.ferme_id
            AND f.proprietaire_id = $3
            AND r.prix_unitaire_poussin IS NULL
          RETURNING r.id, r.poulailler_id, 'Poussins' AS produit, 'sujets' AS unite,
                    false AS en_sacs, r.id AS bande_id, r.provenance,
                    coalesce(r.poussins_commandes, r.poussins_recus) AS quantite,
                    r.date_debut AS date_reception`,
  };
  const condition = REQUETES[origine];
  const parametres = [Number(prixUnitaire), receptionId, req.utilisateur.id];
  if (origine === "poussins") parametres.push(provenance);

  try {
    const { rows, rowCount } = await pool.query(condition, parametres);

    if (rowCount === 0) {
      return res.status(404).json({
        erreur: "Réception introuvable, ou son prix est déjà renseigné.",
      });
    }

    const ligne = rows[0];

    parProprietaire(req, {
      action: "prix_reception_renseigne",
      cibleType: "reception",
      cibleId: Number(receptionId),
      poulaillerId: ligne.poulailler_id,
      bandeId: ligne.bande_id,
      details: (() => {
        // Le journal garde ce que le propriétaire a saisi, dans SON unité :
        // « 4 flacons de 1 000 doses à 12 000 F » se relit, « 4 000 doses à
        // 12 F » demande un calcul pour vérifier.
        const doses = ligne.doses_par_unite ? Number(ligne.doses_par_unite) : null;
        const parAchat = ligne.en_sacs ? POIDS_SAC_KG : (doses ?? 1);
        return {
        origine,
        produit: ligne.produit,
        quantite: Number(ligne.quantite) / parAchat,
        unite: ligne.en_sacs ? "sacs" : doses ? "flacons" : ligne.unite,
        prixUnitaire: Number(prixUnitaire),
        unitePrix: ligne.en_sacs
          ? `sac de ${POIDS_SAC_KG} kg`
          : doses
            ? `flacon de ${doses} doses`
            : origine === "poussins" ? "poussin" : ligne.unite,
        ...(ligne.provenance ? { provenance: ligne.provenance } : {}),
        dateReception: ligne.date_reception,
        };
      })(),
    });

    res.json({ id: Number(receptionId), origine, prixUnitaire: Number(prixUnitaire) });
  } catch (erreur) {
    console.error("Erreur prix d'une réception :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// ------------------------------------------- nommer un produit photographié
//
// Le responsable a photographié le produit au lieu de l'écrire. Le
// propriétaire, qui sait lire, regarde la photo et lui donne son nom.
//
// SÉPARÉ DU PRIX, ET C'EST TOUT L'INTÉRÊT. Quand c'est l'ouvrier qui a
// payé, le prix est saisi dès la réception : le propriétaire n'ouvrirait
// jamais l'écran des prix, et le produit resterait anonyme pour toujours.
// Nommer et chiffrer sont deux manques indépendants.
//
// On ne RENOMME pas : la condition « nom IS NULL » protège le nom déjà
// donné. Une correction après coup passe par SEDAP, qui en garde la trace
// avec son motif — sans quoi le libellé d'une dépense pourrait changer
// discrètement sur une facture déjà lue.
async function nommerProduit(req, res) {
  const { receptionId } = req.params;
  const nom = String(req.body.nom ?? "").trim();

  if (nom.length < 2) {
    return res.status(400).json({ erreur: "Donnez un nom d'au moins deux lettres." });
  }
  if (nom.length > 150) {
    return res.status(400).json({ erreur: "Ce nom est trop long." });
  }

  try {
    const { rows, rowCount } = await pool.query(
      `UPDATE stock_autres_produits r
          SET nom = $1
        FROM poulaillers pl, fermes f
        WHERE r.id = $2
          AND pl.id = r.poulailler_id
          AND f.id = pl.ferme_id
          AND f.proprietaire_id = $3
          AND r.nom IS NULL
        RETURNING r.id, r.poulailler_id, r.photo_url,
                  r.quantite_recue AS quantite, r.date_reception`,
      [nom, receptionId, req.utilisateur.id]
    );

    if (rowCount === 0) {
      return res.status(404).json({
        erreur: "Réception introuvable, ou ce produit porte déjà un nom.",
      });
    }

    const ligne = rows[0];
    const { rows: rattachement } = await pool.query(
      "SELECT bande_id FROM receptions_ferme WHERE origine = 'autre' AND id = $1",
      [receptionId]
    );

    parProprietaire(req, {
      action: "produit_nomme",
      cibleType: "reception",
      cibleId: Number(receptionId),
      poulaillerId: ligne.poulailler_id,
      bandeId: rattachement[0]?.bande_id ?? undefined,
      details: {
        origine: "autre",
        produit: nom,
        quantite: Number(ligne.quantite),
        unite: "unités",
        photoUrl: ligne.photo_url,
        dateReception: ligne.date_reception,
      },
    });

    res.json({ id: Number(receptionId), origine: "autre", nom });
  } catch (erreur) {
    console.error("Erreur nommage d'un produit :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = {
  receptionsAChiffrer, registreReceptions, renseignerPrix, nommerProduit, LIBELLE_POSTE };
