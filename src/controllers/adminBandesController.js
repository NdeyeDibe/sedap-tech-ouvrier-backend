const pool = require("../db/pool");
const { parAdmin, differences } = require("../services/journal");
const { ACTIONS_VISIBLES } = require("../utils/corrections");
const { nomStockAffiche } = require("../utils/nomsStock");
const { icaDeLaBande } = require("../services/icaBande");
const { joursDeLaBande } = require("../services/joursSaisie");
const {
  REQUETE_PROGRAMME,
  REQUETE_DEPENSES,
  REQUETE_STOCK,
  LIBELLE_POSTE,
  REQUETE_PHOTOS,
  originesDesPhotos,
  avecOrigine,
  libelleJour,
} = require("./proprietaireController");

// Combien de jours d'historique l'écran reçoit d'un coup. La maquette en
// montre six et propose « Voir les 35 jours » : une bande dure rarement
// plus de 45 jours, autant tout envoyer et laisser l'écran replier.
const JOURS_HISTORIQUE = 60;

// Jour à partir duquel la vente s'ouvre (même seuil que l'appli ouvrier).
const JOUR_VENTE = 25;

// Sur quoi porte une entrée du journal, pour l'écran.
//
// Les clés doivent couvrir ACTIONS_VISIBLES : une action absente d'ici
// s'affiche sans type, une action absente de LÀ-BAS ne s'affiche pas du
// tout. Les deux listes avaient divergé — la journée ajoutée par SEDAP et
// les réceptions déplacées ou supprimées n'apparaissaient nulle part dans
// le journal de la bande (relevé le 28 nov. 2026).
const TYPE_CORRECTION = {
  bande_corrigee: "bande",
  saisie_corrigee: "saisie",
  saisie_ajoutee: "saisie_ajoutee",
  vente_corrigee: "vente",
  vente_supprimee_admin: "vente_supprimee",
  reception_corrigee: "reception",
  reception_deplacee: "reception_deplacee",
  reception_supprimee: "reception_supprimee",
};

/**
 * Ce que l'écran montre comme « avant → après » pour une entrée du journal.
 *
 * La plupart des actions écrivent un bloc `champs` tout prêt. Deux n'en
 * ont pas, parce qu'elles ne modifient aucun champ : déplacer une
 * réception d'un produit à l'autre, et en supprimer une. Sans cette
 * traduction elles s'afficheraient comme une correction vide, c'est-à-dire
 * comme rien du tout.
 */
function champsDuJournal(c) {
  const d = c.details ?? {};

  if (c.action === "reception_deplacee") {
    return [
      {
        cle: "produit",
        libelle: `Produit · ${d.quantite ?? ""} ${d.unite ?? ""}`.trim(),
        avant: d.de ?? null,
        apres: d.vers ?? null,
      },
    ];
  }

  if (c.action === "reception_supprimee") {
    const s = d.supprimee ?? {};
    return [
      {
        cle: "reception",
        libelle: d.produit ?? "Réception",
        avant:
          s.quantiteRecue == null
            ? "Réception"
            : `${s.quantiteRecue} ${s.unite ?? ""}`.trim(),
        apres: "Supprimée",
      },
    ];
  }

  return Object.entries(d.champs ?? {}).map(([colonne, v]) => ({
    cle: colonne,
    libelle: v.libelle ?? colonne,
    avant: v.avant,
    apres: v.apres,
  }));
}

// Une date PostgreSQL en AAAA-MM-JJ, sans décalage de fuseau.
function jourISO(valeur) {
  const d = valeur instanceof Date ? valeur : new Date(valeur);
  if (Number.isNaN(d.getTime())) return "";
  const deux = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())}`;
}

// Correction d'une bande par SEDAP — cahier admin, section « corrections ».
//
// Pourquoi cet écran existe : l'ouvrier saisit les poussins à la création de
// la bande, une seule fois, et plus rien n'est rattrapable ensuite. Un
// retour terrain (sept. 2026) : reçus et morts à l'arrivée intervertis, et
// la bande se retrouve avec 4 sujets vivants au lieu de plusieurs centaines.
// Tout le suivi devient faux — effectifs, mortalité, bilan — sans aucun
// moyen de revenir en arrière autrement qu'en base de production.
//
// Deux règles qui tiennent tout :
//
//  1. Rien ne passe en silence. Chaque correction est inscrite au journal
//     avec l'ancienne ET la nouvelle valeur, et le propriétaire la voit sur
//     sa bande. Corriger les chiffres d'argent de quelqu'un sans le lui dire
//     est le meilleur moyen de lui faire perdre confiance dans l'appli.
//
//  2. On refuse plutôt que de casser. L'effectif de départ (reçus − morts à
//     l'arrivée) doit rester au moins égal à ce qui est déjà mort et vendu,
//     sinon effectif_restant() devient négatif et tous les écrans mentent.

// Les champs corrigeables. Tout le reste (numéro, poulailler, dates,
// statut) relève d'autres actions, avec leurs propres règles.
const CHAMPS = [
  "poussins_commandes",
  "poussins_recus",
  "morts_a_larrivee",
  "provenance",
  "souche",
  "poids_reception_g",
  "poussins_paye_par",
  "prix_unitaire_poussin",
];

// Nom lisible, pour les messages d'erreur et pour la ligne que verra le
// propriétaire.
const LIBELLES = {
  poussins_commandes: "Poussins commandés",
  poussins_recus: "Poussins reçus",
  morts_a_larrivee: "Morts à l'arrivée",
  provenance: "Provenance",
  souche: "Souche",
  poids_reception_g: "Poids à la réception",
  poussins_paye_par: "Poussins payés par",
  prix_unitaire_poussin: "Prix d'un poussin",
};

// Corps de requête (camelCase) -> colonne.
const DEPUIS_CORPS = {
  poussinsCommandes: "poussins_commandes",
  poussinsRecus: "poussins_recus",
  mortsALArrivee: "morts_a_larrivee",
  provenance: "provenance",
  souche: "souche",
  poidsReceptionG: "poids_reception_g",
  payePar: "poussins_paye_par",
  prixUnitairePoussin: "prix_unitaire_poussin",
};

// Un entier, ou null si la valeur n'est pas exploitable. Les champs
// arrivent du formulaire en chaîne de caractères.
// Absent (undefined) et vide comptent comme « pas de valeur ». Sans le test
// sur undefined, String(undefined) vaut la chaîne "undefined", non vide :
// le contrôle du motif obligatoire passait alors qu'il n'y en avait aucun.
const vide = (valeur) => valeur === null || valeur === undefined || valeur === "";

function entier(valeur) {
  if (vide(valeur)) return null;
  const n = Number(valeur);
  return Number.isInteger(n) ? n : undefined; // undefined = invalide
}

function decimal(valeur) {
  if (vide(valeur)) return null;
  const n = Number(valeur);
  return Number.isFinite(n) ? n : undefined;
}

// Le bilan d'une bande, tel que `bilans_bandes` le calcule. PostgreSQL rend
// les NUMERIC en chaînes : sans cette conversion, « 3200.00 » partirait au
// front comme du texte et s'additionnerait de travers.
function bilanChiffre(ligne) {
  if (!ligne) return null;
  return {
    dureeJours: ligne.duree_jours == null ? null : Number(ligne.duree_jours),
    morts: Number(ligne.morts ?? 0),
    vendus: Number(ligne.vendus ?? 0),
    tauxMortalite: Number(ligne.taux_mortalite ?? 0),
    totalDepenses: Number(ligne.total_depenses ?? 0),
    totalRecettes: Number(ligne.total_recettes ?? 0),
    beneficeNet: Number(ligne.benefice_net ?? 0),
    // Loyer, bâtiment, matériel répartis sur la bande : déduits du
    // bénéfice depuis le 16 déc. 2026, et affichés à part pour qu'on
    // voie d'où vient l'écart avec les seuls achats de stock.
    chargesFerme: Number(ligne.total_charges_ferme ?? 0),
    // Ce qui manque encore pour que le bilan soit complet : des sujets
    // ramassés sans prix, des réceptions sans prix, des poussins sans prix.
    // Les afficher évite qu'on prenne un bilan partiel pour un bilan final.
    sujetsSansPrix: Number(ligne.sujets_sans_prix ?? 0),
    receptionsSansPrix: Number(ligne.receptions_sans_prix ?? 0),
    poussinsSansPrix: !!ligne.poussins_sans_prix,
  };
}

function texte(valeur) {
  if (vide(valeur)) return null;
  const t = String(valeur).trim();
  return t === "" ? null : t;
}

// Applique le corps de la requête sur la ligne existante. Ne touche qu'aux
// champs réellement envoyés : un écran qui ne montre que deux champs ne doit
// pas effacer les six autres.
function fusionner(bande, corps) {
  const apres = {};
  for (const champ of CHAMPS) apres[champ] = bande[champ];

  for (const [cle, colonne] of Object.entries(DEPUIS_CORPS)) {
    if (!(cle in corps)) continue;
    const brut = corps[cle];

    if (colonne === "prix_unitaire_poussin") apres[colonne] = decimal(brut);
    else if (colonne === "provenance" || colonne === "souche" || colonne === "poussins_paye_par")
      apres[colonne] = texte(brut);
    else apres[colonne] = entier(brut);
  }
  return apres;
}

// Renvoie le message d'erreur, ou null si tout est cohérent.
// `deja` = ce qui est déjà mort et vendu sur cette bande.
function verifier(apres, deja) {
  for (const [colonne, valeur] of Object.entries(apres)) {
    if (valeur === undefined) return `${LIBELLES[colonne]} : valeur invalide.`;
  }

  const { poussins_recus: recus, morts_a_larrivee: morts, poussins_commandes: commandes } = apres;

  if (recus === null || recus <= 0) return "Poussins reçus : un nombre supérieur à 0 est attendu.";
  if (morts === null || morts < 0) return "Morts à l'arrivée : un nombre positif ou nul est attendu.";
  if (morts > recus) {
    return `Morts à l'arrivée (${morts}) ne peut pas dépasser les poussins reçus (${recus}).`;
  }
  if (commandes !== null && commandes < 0) {
    return "Poussins commandés : un nombre positif est attendu.";
  }
  if (apres.poids_reception_g !== null && apres.poids_reception_g <= 0) {
    return "Poids à la réception : un nombre de grammes supérieur à 0 est attendu.";
  }
  if (!["ouvrier", "proprietaire"].includes(apres.poussins_paye_par)) {
    return "Poussins payés par : « ouvrier » ou « proprietaire » attendu.";
  }
  if (apres.prix_unitaire_poussin !== null && apres.prix_unitaire_poussin <= 0) {
    return "Prix d'un poussin : un montant supérieur à 0 est attendu.";
  }
  // Même règle qu'à la création (contrainte poussins_prix_si_ouvrier).
  if (apres.poussins_paye_par === "ouvrier" && apres.prix_unitaire_poussin === null) {
    return "Le prix d'un poussin est obligatoire quand c'est l'ouvrier qui a payé.";
  }

  // LA règle : l'effectif de départ doit couvrir ce qui est déjà sorti.
  const depart = recus - morts;
  if (depart < deja.morts + deja.vendus) {
    return (
      `Impossible : cette bande a déjà ${deja.morts} morts et ${deja.vendus} vendus, ` +
      `soit ${deja.morts + deja.vendus} sujets. Avec ${recus} reçus et ${morts} morts à ` +
      `l'arrivée, l'effectif de départ ne serait que de ${depart}. Corrigez d'abord les ` +
      `saisies de mortalité ou les ventes.`
    );
  }

  return null;
}

// PATCH /api/admin/bandes/:id
async function corrigerBande(req, res) {
  const bandeId = Number(req.params.id);
  if (!Number.isInteger(bandeId)) {
    return res.status(400).json({ erreur: "Identifiant de bande invalide." });
  }

  const motif = texte(req.body.motif);
  if (!motif) {
    // Une correction sans raison écrite n'est pas exploitable six mois plus
    // tard, ni par SEDAP ni par le propriétaire qui la découvre.
    return res.status(400).json({ erreur: "Indiquez la raison de la correction." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT b.id, b.numero, b.poulailler_id,
              ${CHAMPS.join(", ")},
              sujets_morts(b.id) AS deja_morts,
              sujets_vendus(b.id) AS deja_vendus
         FROM bandes b
        WHERE b.id = $1
          FOR UPDATE`,
      [bandeId]
    );
    const bande = rows[0];
    if (!bande) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Bande introuvable." });
    }

    const apres = fusionner(bande, req.body);
    const probleme = verifier(apres, {
      morts: Number(bande.deja_morts),
      vendus: Number(bande.deja_vendus),
    });
    if (probleme) {
      await client.query("ROLLBACK");
      return res.status(409).json({ erreur: probleme });
    }

    // Même précaution que pour les ventes : le prix revient en texte de
    // PostgreSQL et paraîtrait modifié à chaque correction.
    const diff = differences(
      {
        ...bande,
        prix_unitaire_poussin:
          bande.prix_unitaire_poussin === null ? null : Number(bande.prix_unitaire_poussin),
      },
      apres,
      CHAMPS
    );
    if (Object.keys(diff).length === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Aucune modification : les valeurs sont identiques." });
    }

    await client.query(
      `UPDATE bandes SET
         poussins_commandes = $2, poussins_recus = $3, morts_a_larrivee = $4,
         provenance = $5, souche = $6, poids_reception_g = $7,
         poussins_paye_par = $8, prix_unitaire_poussin = $9
       WHERE id = $1`,
      [
        bandeId,
        apres.poussins_commandes,
        apres.poussins_recus,
        apres.morts_a_larrivee,
        apres.provenance,
        apres.souche,
        apres.poids_reception_g,
        apres.poussins_paye_par,
        apres.prix_unitaire_poussin,
      ]
    );

    await client.query("COMMIT");

    // Après le COMMIT : le journal ne fait jamais échouer l'action.
    parAdmin(req, {
      action: "bande_corrigee",
      cibleType: "bande",
      cibleId: bandeId,
      bandeId,
      details: {
        motif,
        // Libellés inclus : l'écran du propriétaire affiche la ligne sans
        // avoir à connaître les noms de colonnes.
        champs: Object.fromEntries(
          Object.entries(diff).map(([colonne, valeurs]) => [
            colonne,
            { libelle: LIBELLES[colonne], ...valeurs },
          ])
        ),
      },
    });

    // L'état recalculé, pour que l'écran affiche tout de suite le résultat.
    const { rows: etats } = await pool.query(
      `SELECT effectif_initial, morts, vendus, restant, taux_mortalite
         FROM etat_bandes WHERE bande_id = $1`,
      [bandeId]
    );

    const e = etats[0];
    res.json({
      id: bandeId,
      numero: bande.numero,
      corrections: Object.keys(diff).length,
      // NUMERIC revient de PostgreSQL en chaîne : on le rend en nombre, pour
      // que l'écran n'ait pas à y penser.
      etat: e
        ? {
            effectifInitial: e.effectif_initial,
            morts: e.morts,
            vendus: e.vendus,
            restant: e.restant,
            tauxMortalite: e.taux_mortalite == null ? 0 : Number(e.taux_mortalite),
          }
        : null,
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    console.error("Erreur correction bande :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

// GET /api/admin/bandes/:id — ce que l'écran de correction a besoin
// d'afficher : les valeurs actuelles, ce qui est déjà sorti (la limite à ne
// pas franchir), et l'historique des corrections déjà faites.
async function detailBandeAdmin(req, res) {
  const bandeId = Number(req.params.id);
  if (!Number.isInteger(bandeId)) {
    return res.status(400).json({ erreur: "Identifiant de bande invalide." });
  }

  try {
    const { rows: bandes } = await pool.query(
      `SELECT b.id, b.numero, b.statut, b.date_debut, b.date_fin,
              (now()::date - b.date_debut::date)::int + 1 AS age_jours,
              ${CHAMPS.join(", ")},
              pl.id AS poulailler_id, pl.nom AS poulailler_nom,
              f.id AS ferme_id, f.nom AS ferme_nom,
              o.prenom AS ouvrier_prenom, o.nom AS ouvrier_nom,
              o.telephone AS ouvrier_telephone,
              e.effectif_initial, e.morts, e.vendus, e.restant, e.taux_mortalite,
              coalesce((SELECT sm.mortalite FROM saisies_mortalite sm
                         WHERE sm.bande_id = b.id AND sm.date_saisie = CURRENT_DATE), 0)
                AS morts_aujourdhui
         FROM bandes b
         JOIN poulaillers pl ON pl.id = b.poulailler_id
         LEFT JOIN fermes f ON f.id = pl.ferme_id
         LEFT JOIN personnel pe
           ON pe.poulailler_id = pl.id AND pe.role = 'responsable' AND pe.fin_fonction IS NULL
         LEFT JOIN ouvriers o ON o.id = pe.ouvrier_id
         LEFT JOIN etat_bandes e ON e.bande_id = b.id
        WHERE b.id = $1`,
      [bandeId]
    );

    const b = bandes[0];
    if (!b) return res.status(404).json({ erreur: "Bande introuvable." });

    // Le reste du contenu vient des mêmes requêtes que l'écran du
    // propriétaire — c'est ce que demande le cahier admin (section IX).
    const [
      saisies, programme, depenses, stock, ventes, receptions, corrections, bilan,
      alimentTotal, produitsUtilises,
    ] = await Promise.all([
      // Les JOURNÉES de la bande, celles sans saisie comprises. Avant,
      // cette liste partait des mortalités enregistrées : un jour que
      // personne n'avait saisi n'avait pas de ligne et disparaissait,
      // alors que le responsable et le propriétaire le voient désormais.
      // SEDAP ne pouvait donc pas constater l'oubli qu'elle est la seule
      // à pouvoir corriger.
      joursDeLaBande(bandeId),
      pool.query(REQUETE_PROGRAMME, [bandeId]),
      pool.query(REQUETE_DEPENSES, [bandeId]),
      pool.query(REQUETE_STOCK, [b.poulailler_id]),
      // Les deux listes du cahier admin : ventes à la ferme saisies par
      // l'ouvrier, et ramassages du propriétaire avec leur détail.
      pool.query(
        `SELECT v.id, v.type_vente, v.nom_client, v.telephone_client,
                v.quantite, v.prix_unitaire, v.date_vente, v.auteur_type,
                coalesce((SELECT sum(d.quantite) FROM ventes_details d WHERE d.vente_id = v.id), 0)
                  AS detaille,
                coalesce((SELECT count(*) FROM ventes_details d WHERE d.vente_id = v.id), 0)
                  AS lignes_detail
           FROM ventes v
          WHERE v.bande_id = $1
          ORDER BY v.date_vente DESC`,
        [bandeId]
      ),
      // Les réceptions de stock rattachées à cette bande (la vue les relie
      // par la date). Les poussins ont leur propre bloc, on les écarte.
      pool.query(
        // La jointure rapporte ce qui a été COMPTÉ à la réception : « 4
        // flacons de 1 000 doses » plutôt que « 4 000 doses », qui ne dit
        // pas ce que l'ouvrier a eu entre les mains.
        // Les « autres produits » (nom libre) sont inclus depuis nov. 2026 :
        // ils étaient invisibles ici, donc impossibles à corriger, alors
        // qu'une quantité fausse y fausse le bilan comme ailleurs. Les
        // poussins restent écartés, ils ont leur propre bloc.
        //
        // La jointure est conditionnée à l'origine : les identifiants des
        // deux tables se recouvrent (il existe un stock_receptions n° 7 ET
        // un stock_autres_produits n° 7), et sans ce garde-fou un « autre
        // produit » hériterait des flacons et des doses d'un vaccin.
        `SELECT r.origine, r.id, r.poste, r.nom, r.unite, r.quantite, r.prix_unitaire,
                r.provenance, r.date_reception, r.source, r.photo_url,
                sr.unites_recues, sr.doses_par_unite,
                -- La catégorie et la variété du produit : c'est ce qui
                -- permet à l'écran de proposer de ranger la réception
                -- sous une autre variété de la même catégorie (aliment
                -- croissance saisi en démarrage, relevé le 25 nov. 2026).
                sp.produit_id, sp.variante_id,
                -- Le code brut de l'unité et la contenance d'un « autre
                -- produit » : la vue en compose le libellé, l'écran de
                -- correction a besoin des valeurs pour les modifier.
                sap.unite AS unite_autre, sap.contenance
           FROM receptions_ferme r
           LEFT JOIN stock_receptions sr
                  ON sr.id = r.id AND r.origine = 'produit'
           LEFT JOIN stock_produits sp ON sp.id = sr.stock_produit_id
           LEFT JOIN stock_autres_produits sap
                  ON sap.id = r.id AND r.origine = 'autre'
          WHERE r.bande_id = $1 AND r.origine IN ('produit', 'autre')
          ORDER BY r.date_reception DESC`,
        [bandeId]
      ),
      // Le journal nomme qui a corrigé : une trace anonyme ne sert à rien
      // quand il faut rappeler la personne pour comprendre.
      pool.query(
        `SELECT j.id, j.cree_le, j.details, j.action,
                a.prenom AS admin_prenom, a.nom AS admin_nom
           FROM journal_activite j
           LEFT JOIN admins a ON a.id = j.acteur_id AND j.acteur_type = 'admin'
          WHERE j.bande_id = $1
            AND j.action = ANY($2)
          ORDER BY j.cree_le DESC
          LIMIT 50`,
        [bandeId, ACTIONS_VISIBLES]
      ),
      // Le bilan chiffré, pris tel quel dans `bilans_bandes` — la même vue
      // que l'écran Finances du propriétaire. Le refaire ici ferait courir
      // le risque d'un écart de quelques francs entre son bilan et celui de
      // SEDAP : discussion impossible à trancher au téléphone.
      pool.query(
        `SELECT duree_jours, morts, vendus, taux_mortalite,
                total_depenses, total_recettes, sujets_sans_prix, benefice_net,
                receptions_sans_prix, poussins_sans_prix, total_charges_ferme
           FROM bilans_bandes WHERE bande_id = $1`,
        [bandeId]
      ),
      // Tout l'aliment distribué sur la bande, par type. L'écran le montrait
      // jour par jour dans l'historique ; une bande close se juge sur le
      // total, et personne n'allait additionner quarante-cinq lignes.
      //
      // Le détail par jour revient quand même (Mengué, 1er déc. 2026),
      // mais replié : l'historique mélange les types sur une seule ligne
      // de sacs, donc savoir quel jour est parti du démarrage plutôt que
      // de la croissance n'était lisible nulle part.
      pool.query(
        `SELECT type_aliment,
                coalesce(sum(sacs), 0)               AS sacs,
                coalesce(sum(kg_supplementaires), 0) AS kg,
                json_agg(
                  json_build_object(
                    'date', date_saisie,
                    'sacs', sacs,
                    'kg', kg_supplementaires
                  ) ORDER BY date_saisie DESC
                )                                    AS lignes
           FROM saisies_alimentation
          WHERE bande_id = $1
          GROUP BY type_aliment
          -- Dans l'ordre de l'élevage, pas dans l'ordre alphabétique :
          -- « Croissance, Démarrage, Finition » se lit comme une erreur.
          ORDER BY CASE type_aliment
                     WHEN 'demarrage'  THEN 1
                     WHEN 'croissance' THEN 2
                     WHEN 'finition'   THEN 3
                     ELSE 4
                   END`,
        [bandeId]
      ),
      // Tous les produits sortis du stock pour cette bande, cumulés :
      // vaccins, vitamines, antistress et les produits propres au
      // responsable, qui ne sont nulle part ailleurs sur la fiche.
      //
      // Le cumul ne suffisait pas (Mengué, 1er déc. 2026) : « 8 doses,
      // 2 sorties » ne dit pas quand ni combien à chaque fois, donc
      // impossible de recouper avec le programme ni de repérer la sortie
      // de trop. On rapporte donc chaque sortie, la plus récente
      // d'abord, en plus du total.
      pool.query(
        `SELECT coalesce(sp.nom, sa.nom)          AS nom,
                sp.produit_id                     AS produit_id,
                sp.unite                          AS unite,
                sum(pu.quantite)                  AS quantite,
                min(pu.date_saisie)               AS premiere,
                max(pu.date_saisie)               AS derniere,
                count(*)                          AS sorties,
                json_agg(
                  json_build_object('date', pu.date_saisie, 'quantite', pu.quantite)
                  ORDER BY pu.date_saisie DESC, pu.id DESC
                )                                 AS lignes
           FROM produits_utilises pu
           LEFT JOIN stock_produits sp        ON sp.id = pu.stock_produit_id
           LEFT JOIN stock_autres_produits sa ON sa.id = pu.stock_autre_produit_id
          WHERE pu.bande_id = $1
          GROUP BY 1, 2, 3
          ORDER BY 1`,
        [bandeId]
      ),

    ]);

    // Les jours déjà corrigés, pour l'icône crayon de l'historique.
    const joursCorriges = new Set(
      corrections.rows
        .filter((c) => c.action === "saisie_corrigee" && c.details?.date)
        .map((c) => String(c.details.date).slice(0, 10))
    );

    const aujourdhui = new Date().toISOString().slice(0, 10);
    const totalDepenses = depenses.rows.reduce((t, d) => t + Number(d.cout), 0);

    // L'indice de conversion, calculé par le service que partagent les
    // trois interfaces — même formule partout, comme le demande le guide.
    const ica = await icaDeLaBande(pool, b);

    res.json({
      bande: {
        id: b.id,
        numero: b.numero,
        statut: b.statut,
        dateDebut: b.date_debut,
        dateFin: b.date_fin,
        ageJours: Number(b.age_jours),
        // Le bouton « Démarrer la vente » s'ouvre à J25 côté ouvrier.
        ventePossibleDepuis: JOUR_VENTE,
        poussinsCommandes: b.poussins_commandes,
        poussinsRecus: b.poussins_recus,
        mortsALArrivee: b.morts_a_larrivee,
        provenance: b.provenance,
        souche: b.souche,
        poidsReceptionG: b.poids_reception_g,
        payePar: b.poussins_paye_par,
        prixUnitairePoussin: b.prix_unitaire_poussin == null ? null : Number(b.prix_unitaire_poussin),
      },
      poulailler: { id: b.poulailler_id, nom: b.poulailler_nom },
      ferme: { id: b.ferme_id, nom: b.ferme_nom },
      responsable: b.ouvrier_prenom
        ? { prenom: b.ouvrier_prenom, nom: b.ouvrier_nom, telephone: b.ouvrier_telephone }
        : null,

      etat: {
        effectifInitial: b.effectif_initial,
        morts: b.morts,
        mortsAujourdhui: Number(b.morts_aujourdhui),
        vendus: b.vendus,
        restant: b.restant,
        tauxMortalite: b.taux_mortalite == null ? 0 : Number(b.taux_mortalite),
      },

      // Maquette 18 — le bilan de la bande, identique à celui du
      // propriétaire. Une bande en cours en a un aussi : il est partiel,
      // l'écran le dit.
      bilan: bilanChiffre(bilan.rows[0]),

      // L'indice de conversion : une ligne par pesée, et de quoi dire
      // à l'écran ce sur quoi il s'appuie.
      ica,

      alimentTotal: alimentTotal.rows.map((a) => ({
        type: a.type_aliment,
        sacs: Number(a.sacs),
        kg: Number(a.kg),
        lignes: (a.lignes ?? [])
          .map((l) => ({
            date: l.date,
            sacs: Number(l.sacs ?? 0),
            kg: Number(l.kg ?? 0),
          }))
          // Un jour sans distribution de CE type est une ligne vide : la
          // saisie existe parce qu'un autre type a été donné.
          .filter((l) => l.sacs > 0 || l.kg > 0),
      })),

      produitsUtilises: produitsUtilises.rows.map((p) => ({
        // « Pot 1 kg » existe en vitamines, en antistress et en
        // anticoccidien : seul, il ne dit pas quel produit est sorti du
        // stock (Mengué, 1er déc. 2026). La famille n'est ajoutée que
        // lorsqu'elle lève une ambiguïté réelle.
        nom: nomStockAffiche(p.produit_id, p.nom) || 'Sans nom',
        produitId: p.produit_id,
        unite: p.unite,
        quantite: Number(p.quantite),
        sorties: Number(p.sorties),
        premiere: p.premiere,
        derniere: p.derniere,
        lignes: (p.lignes ?? []).map((l) => ({
          date: l.date,
          quantite: Number(l.quantite),
        })),
      })),

      // Un jour se verrouille au changement de jour : passé cette limite,
      // l'ouvrier ne peut plus y toucher, seul SEDAP le peut.
      nombreManquants: saisies.nombreManquants,
      saisies: saisies.jours.slice(0, JOURS_HISTORIQUE).map((j) => {
        const jour = jourISO(j.date);
        return {
          date: j.date,
          jour: j.jour,
          etatSaisie: j.etatSaisie,
          manques: j.manques,
          saisiLe: j.saisiLe,
          morts: j.morts,
          sacs: j.sacs,
          kg: j.kg,
          etat: j.etat,
          aVocal: j.aVocal,
          photos: j.photos,
          verrouillee: jour !== aujourdhui,
          corrigee: joursCorriges.has(jour),
        };
      }),

      programme: programme.rows.map((p) => ({
        // Le RANG identifie l'acte, pas son nom : le programme contient
        // trois « Antistress » et deux « Vitamine ». Sans lui, déclarer
        // celui de J9 pourrait valider celui de J21.
        ordre: p.ordre,
        nom: p.nom,
        type: p.type,
        jourDebut: p.jour_debut,
        jourFin: p.jour_fin,
        datePrevue: p.date_prevue,
        dateLimite: p.date_limite,
        confirme: p.confirme,
        dateFaite: p.date_faite,
        enRetard: p.en_retard,
        // Pesages : le poids relevé, et s'il tombe dans la fourchette
        // attendue. Nuls sur les autres actes. Sans eux, l'écran disait
        // « Fait » sans jamais montrer le chiffre.
        poidsMesureG: p.poids_mesure_g === null ? null : Number(p.poids_mesure_g),
        poidsMinG: p.poids_min_g === null ? null : Number(p.poids_min_g),
        poidsMaxG: p.poids_max_g === null ? null : Number(p.poids_max_g),
        dansFourchette: p.dans_fourchette,
        // Les jours réellement donnés. « Vitamine / Antistress J1 à J5 »
        // est un traitement de cinq jours ; le responsable en donne
        // parfois trois. SEDAP doit lire lesquels, pas seulement « fait »
        // (Mengué, 12 déc. 2026).
        joursFaits: (p.jours_faits ?? []).map(Number),
      })),

      depenses: {
        lignes: depenses.rows.map((d) => ({
          poste: d.poste,
          libelle: LIBELLE_POSTE[d.poste] ?? d.poste,
          quantite: Number(d.quantite),
          cout: Number(d.cout),
        })),
        total: totalDepenses,
      },

      ventes: ventes.rows.map((v) => ({
        id: v.id,
        type: v.type_vente,
        client: v.nom_client,
        telephone: v.telephone_client,
        quantite: Number(v.quantite),
        prixUnitaire: v.prix_unitaire === null ? null : Number(v.prix_unitaire),
        montant: v.prix_unitaire === null ? null : Number(v.quantite) * Number(v.prix_unitaire),
        date: v.date_vente,
        auteur: v.auteur_type,
        // Un ramassage se chiffre ligne par ligne : tant que le détail est
        // incomplet, ces sujets ne comptent pas dans les recettes.
        detaille: Number(v.detaille),
        lignesDetail: Number(v.lignes_detail),
      })),

      receptions: receptions.rows.map((r) => ({
        // L'origine dit à quelle table appartient cet identifiant, donc
        // quelle route de correction l'écran doit appeler.
        origine: r.origine,
        // La photo prise par le responsable quand il n'a pas su écrire le
        // nom. Sans elle, l'admin n'aurait aucun moyen de nommer le
        // produit depuis la fenêtre de correction.
        photoUrl: r.photo_url ?? null,
        nomManquant: r.origine === "autre" && !r.nom,
        id: r.id,
        poste: r.poste,
        // « Pot 1 kg » existe en vitamines, en antistress et en
        // anticoccidien : seul, il ne dit pas ce qui a été reçu, et la
        // liste des réceptions en alignait plusieurs identiques (relevé
        // par Ndeye, 14 déc. 2026). La famille n'est ajoutée que
        // lorsqu'elle est nécessaire.
        nom: nomStockAffiche(r.produit_id, r.nom),
        unite: r.unite,
        quantite: Number(r.quantite),
        prixUnitaire: r.prix_unitaire === null ? null : Number(r.prix_unitaire),
        montant: r.prix_unitaire === null ? null : Number(r.quantite) * Number(r.prix_unitaire),
        provenance: r.provenance,
        date: r.date_reception,
        // Pour les vaccins : le nombre de flacons et leur contenance.
        // Nuls partout ailleurs, où l'unité achetée est l'unité stockée.
        unitesRecues: r.unites_recues === null ? null : Number(r.unites_recues),
        dosesParUnite: r.doses_par_unite === null ? null : Number(r.doses_par_unite),
        produitId: r.produit_id ?? null,
        varianteId: r.variante_id ?? null,
        uniteAutre: r.unite_autre ?? null,
        contenance: r.contenance === null || r.contenance === undefined ? null : Number(r.contenance),
        // Qui a payé : l'ouvrier saisit son prix, le propriétaire chiffre
        // la sienne plus tard depuis son écran Réceptions.
        payePar: r.source,
      })),

      stock: stock.rows.map((s) => ({
        produitId: s.produit_id,
        varianteId: s.variante_id,
        nom: nomStockAffiche(s.produit_id, s.nom),
        unite: s.unite,
        quantite: Number(s.quantite),
      })),

      corrections: corrections.rows.map((c) => ({
        id: c.id,
        le: c.cree_le,
        type: TYPE_CORRECTION[c.action] ?? "bande",
        // Le jour concerné, pour les corrections de saisie.
        date: c.details?.date ?? null,
        par: [c.admin_prenom, c.admin_nom].filter(Boolean).join(" ") || "SEDAP",
        motif: c.details?.motif ?? null,
        champs: champsDuJournal(c),
      })),
    });
  } catch (erreur) {
    console.error("Erreur détail bande admin :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// ------------------------------------------- correction d'une saisie

// PATCH /api/admin/bandes/:id/saisies/:date
//
// Une journée se verrouille au changement de jour : l'ouvrier ne peut plus
// y revenir, et c'était jusqu'ici définitif. Une faute de frappe (30 morts
// au lieu de 3) restait donc dans les chiffres pour toujours.
//
// Ce qui se corrige : la mortalité du jour, l'état de santé, et les
// quantités d'aliment. Les photos et le vocal ne se corrigent pas — ce sont
// des preuves, pas des valeurs.
async function corrigerSaisie(req, res) {
  const bandeId = Number(req.params.id);
  const jour = String(req.params.date ?? "");

  if (!Number.isInteger(bandeId)) {
    return res.status(400).json({ erreur: "Identifiant de bande invalide." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(jour)) {
    return res.status(400).json({ erreur: "Date attendue au format AAAA-MM-JJ." });
  }

  const motif = texte(req.body.motif);
  if (!motif) {
    return res.status(400).json({ erreur: "Indiquez la raison de la correction." });
  }

  const mortalite = "mortalite" in req.body ? entier(req.body.mortalite) : undefined;
  const etat = "etat" in req.body ? texte(req.body.etat) : undefined;

  // Alimentation et produits consommés : leur correction touche aussi le
  // stock, d'où deux fonctions dédiées plus bas.
  const alimentation = Array.isArray(req.body.alimentation) ? req.body.alimentation : undefined;
  const produits = Array.isArray(req.body.produits) ? req.body.produits : undefined;
  // Produits qui n'avaient PAS été déclarés ce jour-là : le responsable
  // s'en souvient après coup. corrigerProduits ne sait que modifier une
  // ligne existante, d'où cette entrée séparée.
  const produitsAjoutes = Array.isArray(req.body.produitsAjoutes) ? req.body.produitsAjoutes : undefined;
  // « Rien distribué ce jour-là » : l'étape alimentation a bien été
  // passée, simplement sans rien donner. Sans ce chemin, une journée à
  // laquelle il ne manquait que l'alimentation restait incomplète pour
  // toujours, même après le passage de SEDAP (Mengué, 16 déc. 2026).
  const aucunAliment = req.body.aucunAliment === true;

  if (
    mortalite === undefined &&
    etat === undefined &&
    alimentation === undefined &&
    produits === undefined &&
    produitsAjoutes === undefined &&
    !aucunAliment
  ) {
    return res.status(400).json({ erreur: "Rien à corriger." });
  }
  if (aucunAliment && alimentation && alimentation.length > 0) {
    return res.status(400).json({
      erreur: "Choisissez : soit rien n'a été distribué, soit les quantités.",
    });
  }
  if (mortalite !== undefined && (mortalite === null || mortalite < 0)) {
    return res.status(400).json({ erreur: "Mortalité : un nombre positif ou nul est attendu." });
  }
  if (etat !== undefined && !["bien", "anormal", "urgent"].includes(etat)) {
    return res.status(400).json({ erreur: "État : « bien », « anormal » ou « urgent » attendu." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: avant } = await client.query(
      `SELECT sm.mortalite, ss.etat
         FROM saisies_mortalite sm
         LEFT JOIN saisies_sante ss
           ON ss.bande_id = sm.bande_id AND ss.date_saisie = sm.date_saisie
        WHERE sm.bande_id = $1 AND sm.date_saisie = $2::date
          FOR UPDATE OF sm`,
      [bandeId, jour]
    );
    const ligne = avant[0];
    if (!ligne) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Aucune saisie ce jour-là pour cette bande." });
    }

    // Même garde-fou que pour la bande : la mortalité corrigée ne doit pas
    // faire passer l'effectif restant sous zéro.
    if (mortalite !== undefined) {
      const { rows: etats } = await client.query(
        `SELECT effectif_initial(b.id) AS depart,
                sujets_morts(b.id) AS morts,
                sujets_vendus(b.id) AS vendus
           FROM bandes b WHERE b.id = $1`,
        [bandeId]
      );
      const e = etats[0];
      const mortsApres = Number(e.morts) - Number(ligne.mortalite) + mortalite;
      if (Number(e.depart) - mortsApres - Number(e.vendus) < 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          erreur:
            `Impossible : avec ${mortalite} morts ce jour-là, le total des morts ` +
            `(${mortsApres}) et des vendus (${e.vendus}) dépasserait l'effectif de ` +
            `départ (${e.depart}).`,
        });
      }

      await client.query(
        "UPDATE saisies_mortalite SET mortalite = $3 WHERE bande_id = $1 AND date_saisie = $2::date",
        [bandeId, jour, mortalite]
      );
    }

    if (etat !== undefined) {
      // La saisie santé peut manquer (journée sans passage) : on la crée.
      await client.query(
        `INSERT INTO saisies_sante (bande_id, date_saisie, etat)
         VALUES ($1, $2::date, $3)
         ON CONFLICT (bande_id, date_saisie) DO UPDATE SET etat = EXCLUDED.etat`,
        [bandeId, jour, etat]
      );
    }

    // Ces deux-là rendent au stock ce que l'ancienne saisie avait déduit
    // avant de déduire la nouvelle, et refusent de faire passer un stock
    // sous zéro.
    const aliments = alimentation
      ? await corrigerAlimentation(client, bandeId, jour, alimentation)
      : null;
    const produitsChanges = produits
      ? await corrigerProduits(client, bandeId, jour, produits)
      : [];
    const nouveauxProduits = produitsAjoutes
      ? await ajouterProduits(client, bandeId, jour, produitsAjoutes)
      : [];

    // Marque l'étape comme passée sans rien distribuer. La journée cesse
    // alors d'être comptée incomplète, exactement comme quand le
    // responsable coche « Vu, rien à distribuer ».
    let alimentationVide = false;
    if (aucunAliment) {
      const { rowCount } = await client.query(
        `INSERT INTO saisies_sans_donnee (bande_id, date_saisie, etape)
         VALUES ($1, $2::date, 'alimentation')
         ON CONFLICT (bande_id, date_saisie, etape) DO NOTHING`,
        [bandeId, jour]
      );
      alimentationVide = rowCount > 0;
    }

    const diff = differences(
      { mortalite: ligne.mortalite, etat: ligne.etat },
      {
        ...(mortalite !== undefined ? { mortalite } : {}),
        ...(etat !== undefined ? { etat } : {}),
      },
      ["mortalite", "etat"]
    );

    if (aliments && aliments.avant !== aliments.apres) {
      diff.alimentation = { avant: aliments.avant, apres: aliments.apres };
    }
    if (alimentationVide) {
      diff.alimentation = { avant: "Non renseigné", apres: "Rien distribué" };
    }
    if (produitsChanges.length > 0 || nouveauxProduits.length > 0) {
      diff.produits = {
        avant: "—",
        apres: [...produitsChanges, ...nouveauxProduits.map((p) => `+ ${p}`)].join(" · "),
      };
    }

    if (Object.keys(diff).length === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ erreur: "Aucune modification : les valeurs sont identiques." });
    }

    await client.query("COMMIT");

    parAdmin(req, {
      action: "saisie_corrigee",
      cibleType: "saisie",
      cibleId: bandeId,
      bandeId,
      details: {
        motif,
        date: jour,
        champs: Object.fromEntries(
          Object.entries(diff).map(([colonne, valeurs]) => [
            colonne,
            { libelle: LIBELLES_SAISIE[colonne] ?? colonne, ...valeurs },
          ])
        ),
      },
    });

    res.json({ bandeId, date: jour, corrections: Object.keys(diff).length });
  } catch (erreur) {
    await client.query("ROLLBACK");
    // Refus métier (stock négatif, ligne inconnue, aliment en double) :
    // le message est fait pour être lu par SEDAP, on le renvoie tel quel.
    if (erreur.statut) return res.status(erreur.statut).json({ erreur: erreur.message });
    console.error("Erreur correction saisie :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

const LIBELLES_SAISIE = {
  mortalite: "Mortalité",
  etat: "État de santé",
  alimentation: "Aliment distribué",
  produits: "Produits utilisés",
};

/**
 * POST /api/admin/bandes/:id/saisies/:date — saisir une journée OUBLIÉE.
 *
 * À ne pas confondre avec corrigerSaisie (PATCH), qui modifie une journée
 * déjà saisie. Ici, il n'y a rien du tout ce jour-là.
 *
 * Pourquoi SEDAP saisit à la place du responsable : il arrive qu'il ne
 * puisse pas le faire lui-même — téléphone cassé, compte verrouillé, ou
 * journée simplement oubliée dont il signale les chiffres par téléphone.
 * Sans ce chemin, le trou restait définitif : le bilan de fin de bande
 * était faux, et personne ne pouvait plus le réparer (demande Mengué,
 * oct. 2026).
 *
 * Trois protections, les mêmes que pour une correction :
 *  - la date doit tomber DANS la bande, et jamais dans le futur ;
 *  - la mortalité ajoutée ne peut pas faire passer l'effectif sous zéro ;
 *  - le motif est obligatoire, et tout part au journal d'activité, que
 *    le propriétaire lit. Une journée saisie par SEDAP ne se confond
 *    jamais avec une journée saisie au poulailler.
 *
 * Les PHOTOS ne sont pas reprises : SEDAP ne les a pas. La journée est
 * donc complète côté chiffres, et le restera sans photo — c'est assumé.
 */
async function saisirJourneeOubliee(req, res) {
  const bandeId = Number(req.params.id);
  const jour = String(req.params.date ?? "");

  if (!Number.isInteger(bandeId)) {
    return res.status(400).json({ erreur: "Identifiant de bande invalide." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(jour)) {
    return res.status(400).json({ erreur: "Date attendue au format AAAA-MM-JJ." });
  }

  const motif = texte(req.body.motif);
  if (!motif) {
    return res.status(400).json({ erreur: "Indiquez pourquoi SEDAP saisit cette journée." });
  }

  const mortalite = entier(req.body.mortalite);
  if (mortalite === null || mortalite < 0) {
    return res.status(400).json({ erreur: "Mortalité : un nombre positif ou nul est attendu." });
  }

  const etat = texte(req.body.etat);
  if (!["bien", "anormal", "urgent"].includes(etat)) {
    return res.status(400).json({ erreur: "État : « bien », « anormal » ou « urgent » attendu." });
  }

  const alimentation = Array.isArray(req.body.alimentation) ? req.body.alimentation : [];
  // Produits consommés ce jour-là (gaz, vitamines, vaccin, « Autre »…),
  // choisis dans le stock du poulailler.
  const produits = Array.isArray(req.body.produits) ? req.body.produits : [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: bandes } = await client.query(
      `SELECT id, date_debut::date AS debut,
              least(coalesce(date_fin::date, current_date), current_date) AS fin
         FROM bandes WHERE id = $1 FOR UPDATE`,
      [bandeId]
    );
    const bande = bandes[0];
    if (!bande) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Bande introuvable." });
    }

    const enISO = (d) => new Date(d).toISOString().slice(0, 10);
    if (jour < enISO(bande.debut) || jour > enISO(bande.fin)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        erreur: `Cette date est hors de la bande (du ${enISO(bande.debut)} au ${enISO(bande.fin)}).`,
      });
    }

    const { rows: deja } = await client.query(
      "SELECT 1 FROM saisies_mortalite WHERE bande_id = $1 AND date_saisie = $2::date",
      [bandeId, jour]
    );
    if (deja.length > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        erreur: "Cette journée est déjà saisie. Passez par la correction pour la modifier.",
      });
    }

    const { rows: etats } = await client.query(
      `SELECT effectif_initial(b.id) AS depart,
              sujets_morts(b.id) AS morts,
              sujets_vendus(b.id) AS vendus
         FROM bandes b WHERE b.id = $1`,
      [bandeId]
    );
    const e = etats[0];
    const mortsApres = Number(e.morts) + mortalite;
    if (Number(e.depart) - mortsApres - Number(e.vendus) < 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        erreur:
          `Impossible : avec ${mortalite} morts ce jour-là, le total des morts ` +
          `(${mortsApres}) et des vendus (${e.vendus}) dépasserait l'effectif de ` +
          `départ (${e.depart}).`,
      });
    }

    await client.query(
      "INSERT INTO saisies_mortalite (bande_id, date_saisie, mortalite) VALUES ($1, $2::date, $3)",
      [bandeId, jour, mortalite]
    );
    await client.query(
      `INSERT INTO saisies_sante (bande_id, date_saisie, etat)
       VALUES ($1, $2::date, $3)
       ON CONFLICT (bande_id, date_saisie) DO UPDATE SET etat = EXCLUDED.etat`,
      [bandeId, jour, etat]
    );

    // Même fonction que la correction : elle rend au stock puis déduit, et
    // refuse de faire passer un stock sous zéro.
    const aliments =
      alimentation.length > 0
        ? await corrigerAlimentation(client, bandeId, jour, alimentation)
        : null;

    // Aucun aliment ce jour-là : l'étape doit quand même être marquée
    // passée, sinon la journée que SEDAP vient de saisir ressort aussitôt
    // comme « Manque : alimentation » (Mengué, 16 déc. 2026).
    if (!aliments) {
      await client.query(
        `INSERT INTO saisies_sans_donnee (bande_id, date_saisie, etape)
         VALUES ($1, $2::date, 'alimentation')
         ON CONFLICT (bande_id, date_saisie, etape) DO NOTHING`,
        [bandeId, jour]
      );
    }

    const produitsAjoutes =
      produits.length > 0 ? await ajouterProduits(client, bandeId, jour, produits) : [];

    await client.query("COMMIT");

    parAdmin(req, {
      action: "saisie_ajoutee",
      cibleType: "saisie",
      cibleId: bandeId,
      bandeId,
      details: {
        motif,
        date: jour,
        champs: {
          mortalite: { libelle: LIBELLES_SAISIE.mortalite, avant: "—", apres: mortalite },
          etat: { libelle: LIBELLES_SAISIE.etat, avant: "—", apres: etat },
          ...(aliments
            ? { alimentation: { libelle: LIBELLES_SAISIE.alimentation, avant: "—", apres: aliments.apres } }
            : {}),
          ...(produitsAjoutes.length > 0
            ? { produits: { libelle: LIBELLES_SAISIE.produits, avant: "—", apres: produitsAjoutes.join(" · ") } }
            : {}),
        },
      },
    });

    res.status(201).json({ bandeId, date: jour, mortalite, etat });
  } catch (erreur) {
    await client.query("ROLLBACK");
    if (erreur.statut) return res.status(erreur.statut).json({ erreur: erreur.message });
    console.error("Erreur saisie d'une journée oubliée :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

// ------------------------------------- alimentation et produits du jour

// Un sac d'aliment. Même valeur que l'application ouvrier (lib/stockMock).
const POIDS_SAC_KG = 50;

const ALIMENTS = {
  demarrage: "Démarrage",
  croissance: "Croissance",
  finition: "Finition",
};

const kgTotal = (sacs, kg) => Number(sacs || 0) * POIDS_SAC_KG + Number(kg || 0);

/**
 * Lit les lignes d'alimentation et les produits consommés d'une journée,
 * pour que la fenêtre de correction montre ce qu'il y a à corriger.
 *
 * GET /api/admin/bandes/:bandeId/saisies/:date/detail
 */
async function detailSaisieAdmin(req, res) {
  const bandeId = Number(req.params.bandeId);
  const { date } = req.params;

  if (!Number.isInteger(bandeId)) {
    return res.status(400).json({ erreur: "Identifiant de bande invalide." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ erreur: "Date attendue au format AAAA-MM-JJ." });
  }

  try {
    const [alimentation, produits, stock] = await Promise.all([
      pool.query(
        `SELECT type_aliment, sacs, kg_supplementaires
           FROM saisies_alimentation
          WHERE bande_id = $1 AND date_saisie = $2::date
          ORDER BY type_aliment`,
        [bandeId, date]
      ),
      // Le stock encore disponible accompagne chaque ligne : SEDAP doit
      // voir tout de suite si augmenter une quantité est possible.
      pool.query(
        `SELECT pu.id, pu.quantite,
                sp.nom AS nom, sp.unite, sp.produit_id, sp.quantite AS stock_restant,
                -- stock_autres_produits n'a pas de colonne unite : un
                -- produit « Autre » est saisi librement par l'ouvrier, sans
                -- unité imposée.
                sap.nom AS nom_autre, sap.quantite AS stock_restant_autre
           FROM produits_utilises pu
           LEFT JOIN stock_produits sp ON sp.id = pu.stock_produit_id
           LEFT JOIN stock_autres_produits sap ON sap.id = pu.stock_autre_produit_id
          WHERE pu.bande_id = $1 AND pu.date_saisie = $2::date
          ORDER BY pu.id`,
        [bandeId, date]
      ),
      // Ce qu'il y a dans le magasin du poulailler, pour la liste
      // déroulante « ajouter un produit » : SEDAP ne doit pas pouvoir
      // déclarer la consommation d'un produit qui n'est pas là (demande
      // Ndeye, oct. 2026). Les deux tables sont réunies ici — un produit
      // du catalogue et un produit « Autre » se choisissent de la même
      // façon dans la liste.
      pool.query(
        `SELECT 'catalogue' AS source, sp.produit_id, sp.variante_id, NULL::int AS autre_id,
                sp.nom, sp.unite, sp.quantite
           FROM stock_produits sp
           JOIN bandes b ON b.poulailler_id = sp.poulailler_id
          -- L'aliment est EXCLU : il a sa propre section, en sacs et en
          -- kilos. Le proposer aussi dans cette liste ouvrirait deux
          -- chemins vers le même stock, avec deux unités différentes.
          WHERE b.id = $1 AND sp.quantite > 0 AND sp.produit_id <> 'aliment'
         UNION ALL
         SELECT 'autre', NULL, NULL, sap.id, sap.nom, '', sap.quantite
           FROM stock_autres_produits sap
           JOIN bandes b ON b.poulailler_id = sap.poulailler_id
          WHERE b.id = $1 AND sap.quantite > 0
          ORDER BY nom`,
        [bandeId]
      ),
    ]);

    res.json({
      bandeId,
      date,
      alimentation: alimentation.rows.map((l) => ({
        typeAliment: l.type_aliment,
        libelle: ALIMENTS[l.type_aliment] ?? l.type_aliment,
        sacs: Number(l.sacs),
        kg: Number(l.kg_supplementaires),
        totalKg: kgTotal(l.sacs, l.kg_supplementaires),
      })),
      produits: produits.rows.map((p) => ({
        id: p.id,
        libelle: p.nom ?? p.nom_autre ?? "Produit",
        categorie: p.produit_id ?? "autres",
        unite: p.unite ?? "",
        quantite: Number(p.quantite),
        // Ce qui reste en stock aujourd'hui, hors cette ligne.
        stockRestant: Number(p.stock_restant ?? p.stock_restant_autre ?? 0),
        estAutre: p.nom === null,
      })),
      // « cle » : un identifiant stable pour la liste déroulante, qui
      // vaut aussi bien pour un produit du catalogue que pour un « Autre ».
      stockDisponible: stock.rows.map((l) => ({
        cle: l.source === "autre" ? `autre:${l.autre_id}` : `${l.produit_id}:${l.variante_id}`,
        libelle: l.nom,
        unite: l.unite ?? "",
        disponible: Number(l.quantite),
        ...(l.source === "autre"
          ? { estAutre: true, autreProduitId: l.autre_id }
          : { produitId: l.produit_id, varianteId: l.variante_id }),
      })),
      aliments: Object.entries(ALIMENTS).map(([valeur, libelle]) => ({ valeur, libelle })),
    });
  } catch (erreur) {
    console.error("Erreur détail d'une saisie :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

/**
 * Corrige les lignes d'alimentation d'une journée, stock compris.
 *
 * Le principe est celui de l'application ouvrier quand elle modifie une
 * saisie du jour : on RE-CRÉDITE d'abord au stock tout ce que l'ancienne
 * saisie avait déduit, puis on déduit la nouvelle. Sans ce retour, corriger
 * 40 kg en 25 kg déduirait 25 kg de plus au lieu d'en rendre 15.
 *
 * Renvoie { avant, apres } pour le journal, ou lève { statut, message }.
 */
async function corrigerAlimentation(client, bandeId, jour, lignes) {
  const vues = new Set();
  const nouvelles = lignes.map((l) => {
    const type = String(l?.typeAliment ?? "");
    if (!ALIMENTS[type]) throw { statut: 400, message: `Type d'aliment inconnu : ${type}.` };
    if (vues.has(type)) {
      throw { statut: 400, message: `${ALIMENTS[type]} apparaît deux fois : une seule ligne par aliment.` };
    }
    vues.add(type);

    const sacs = Number(l.sacs ?? 0);
    const kg = Number(l.kg ?? 0);
    if (!Number.isFinite(sacs) || sacs < 0 || !Number.isFinite(kg) || kg < 0) {
      throw { statut: 400, message: `${ALIMENTS[type]} : des quantités positives ou nulles sont attendues.` };
    }
    return { type, sacs, kg };
  });

  // Une ligne vide n'a pas de sens : c'est une suppression de ligne.
  const retenues = nouvelles.filter((l) => kgTotal(l.sacs, l.kg) > 0);

  const { rows: anciennes } = await client.query(
    `SELECT type_aliment, sacs, kg_supplementaires
       FROM saisies_alimentation
      WHERE bande_id = $1 AND date_saisie = $2::date
      FOR UPDATE`,
    [bandeId, jour]
  );

  for (const a of anciennes) {
    await client.query(
      `UPDATE stock_produits SET quantite = quantite + $1
        WHERE produit_id = 'aliment' AND variante_id = $2
          AND poulailler_id = (SELECT poulailler_id FROM bandes WHERE id = $3)`,
      [kgTotal(a.sacs, a.kg_supplementaires), a.type_aliment, bandeId]
    );
  }

  await client.query(
    "DELETE FROM saisies_alimentation WHERE bande_id = $1 AND date_saisie = $2::date",
    [bandeId, jour]
  );

  // Une distribution réelle contredit « rien distribué » : les deux ne
  // peuvent pas coexister sur la même journée.
  if (retenues.length > 0) {
    await client.query(
      `DELETE FROM saisies_sans_donnee
        WHERE bande_id = $1 AND date_saisie = $2::date AND etape = 'alimentation'`,
      [bandeId, jour]
    );
  }

  for (const l of retenues) {
    await client.query(
      `INSERT INTO saisies_alimentation (bande_id, date_saisie, type_aliment, sacs, kg_supplementaires)
       VALUES ($1, $2::date, $3, $4, $5)`,
      [bandeId, jour, l.type, l.sacs, l.kg]
    );

    const { rows } = await client.query(
      `UPDATE stock_produits SET quantite = quantite - $1
        WHERE produit_id = 'aliment' AND variante_id = $2
          AND poulailler_id = (SELECT poulailler_id FROM bandes WHERE id = $3)
        RETURNING quantite`,
      [kgTotal(l.sacs, l.kg), l.type, bandeId]
    );

    // Le stock ne peut pas devenir négatif : il dirait qu'on a distribué
    // un aliment qui n'est jamais entré dans le poulailler.
    if (rows[0] && Number(rows[0].quantite) < 0) {
      throw {
        statut: 409,
        message:
          `Impossible : ${ALIMENTS[l.type]} passerait à ${Number(rows[0].quantite)} kg en stock. ` +
          `Corrigez d'abord la réception si c'est elle qui est fausse.`,
      };
    }
  }

  const resume = (lignes2) =>
    lignes2
      .map((l) => `${ALIMENTS[l.type_aliment ?? l.type]} ${kgTotal(l.sacs, l.kg_supplementaires ?? l.kg)} kg`)
      .sort()
      .join(", ") || "aucun aliment";

  return { avant: resume(anciennes), apres: resume(retenues) };
}

/**
 * Corrige les quantités de produits consommés ce jour-là.
 *
 * Une quantité ramenée à 0 supprime la ligne : c'est ainsi qu'on retire un
 * produit déclaré par erreur. Le stock suit l'écart, dans un sens comme
 * dans l'autre.
 */
/**
 * AJOUTE des lignes de produits consommés à une journée, et retire les
 * quantités du stock du poulailler.
 *
 * corrigerProduits() ne sait que modifier une ligne existante. Or un
 * responsable qui donne ses chiffres par téléphone cite des produits dont
 * aucune ligne n'existe — et sur une journée oubliée, il n'y en a aucune
 * (demande Ndeye, oct. 2026).
 *
 * Le même garde-fou que pour l'ouvrier : on refuse de consommer plus que
 * ce qu'il y a en magasin. La liste déroulante côté admin ne propose déjà
 * que du stock disponible, mais entre l'ouverture de la fenêtre et son
 * enregistrement, une autre saisie a pu passer.
 *
 * Renvoie la liste des libellés ajoutés, pour le journal.
 */
async function ajouterProduits(client, bandeId, jour, lignes) {
  const ajoutes = [];

  const { rows: poulaillers } = await client.query(
    "SELECT poulailler_id FROM bandes WHERE id = $1",
    [bandeId]
  );
  const poulaillerId = poulaillers[0]?.poulailler_id;
  if (!poulaillerId) throw { statut: 404, message: "Bande introuvable." };

  for (const l of lignes) {
    const quantite = Number(l?.quantite);
    if (!Number.isFinite(quantite) || quantite <= 0) {
      throw { statut: 400, message: "Produit : une quantité supérieure à zéro est attendue." };
    }

    const estAutre = Boolean(l?.estAutre);
    const { rows } = estAutre
      ? await client.query(
          "SELECT id, nom, quantite, NULL AS unite FROM stock_autres_produits WHERE id = $1 AND poulailler_id = $2 FOR UPDATE",
          [Number(l.autreProduitId), poulaillerId]
        )
      : await client.query(
          "SELECT id, nom, quantite, unite FROM stock_produits WHERE poulailler_id = $1 AND produit_id = $2 AND variante_id = $3 FOR UPDATE",
          [poulaillerId, String(l.produitId ?? ""), String(l.varianteId ?? "")]
        );

    const stock = rows[0];
    if (!stock) throw { statut: 400, message: "Ce produit n'existe pas dans le stock de ce poulailler." };
    if (Number(stock.quantite) < quantite) {
      throw {
        statut: 409,
        message: `Impossible : il ne reste que ${Number(stock.quantite)} ${stock.unite ?? ""} de ${stock.nom} en stock.`.replace(/\s+/g, " "),
      };
    }

    const table = estAutre ? "stock_autres_produits" : "stock_produits";
    await client.query(`UPDATE ${table} SET quantite = quantite - $1 WHERE id = $2`, [quantite, stock.id]);

    const colonne = estAutre ? "stock_autre_produit_id" : "stock_produit_id";
    await client.query(
      `INSERT INTO produits_utilises (bande_id, ${colonne}, quantite, date_saisie)
       VALUES ($1, $2, $3, $4::date)`,
      [bandeId, stock.id, quantite, jour]
    );

    ajoutes.push(`${stock.nom} ${quantite}${stock.unite ? " " + stock.unite : ""}`);
  }

  return ajoutes;
}

async function corrigerProduits(client, bandeId, jour, corrections) {
  const changements = [];

  for (const c of corrections) {
    const id = Number(c?.id);
    const quantite = Number(c?.quantite);
    if (!Number.isInteger(id)) throw { statut: 400, message: "Ligne de produit invalide." };
    if (!Number.isFinite(quantite) || quantite < 0) {
      throw { statut: 400, message: "Produit : une quantité positive ou nulle est attendue." };
    }

    const { rows } = await client.query(
      `SELECT pu.id, pu.quantite, pu.stock_produit_id, pu.stock_autre_produit_id,
              coalesce(sp.nom, sap.nom) AS nom
         FROM produits_utilises pu
         LEFT JOIN stock_produits sp ON sp.id = pu.stock_produit_id
         LEFT JOIN stock_autres_produits sap ON sap.id = pu.stock_autre_produit_id
        WHERE pu.id = $1 AND pu.bande_id = $2 AND pu.date_saisie = $3::date
        FOR UPDATE OF pu`,
      [id, bandeId, jour]
    );
    const ligne = rows[0];
    if (!ligne) {
      throw { statut: 404, message: "Cette ligne de produit n'existe pas pour cette journée." };
    }

    const ancienne = Number(ligne.quantite);
    if (ancienne === quantite) continue;

    // Écart positif = on consomme davantage, le stock baisse d'autant.
    const ecart = quantite - ancienne;
    const table = ligne.stock_produit_id ? "stock_produits" : "stock_autres_produits";
    const stockId = ligne.stock_produit_id ?? ligne.stock_autre_produit_id;

    const { rows: apres } = await client.query(
      `UPDATE ${table} SET quantite = quantite - $1 WHERE id = $2 RETURNING quantite`,
      [ecart, stockId]
    );

    if (apres[0] && Number(apres[0].quantite) < 0) {
      throw {
        statut: 409,
        message:
          `Impossible : ${ligne.nom ?? "ce produit"} passerait à ${Number(apres[0].quantite)} en stock. ` +
          `Corrigez d'abord la réception si c'est elle qui est fausse.`,
      };
    }

    if (quantite === 0) {
      await client.query("DELETE FROM produits_utilises WHERE id = $1", [id]);
    } else {
      await client.query("UPDATE produits_utilises SET quantite = $2 WHERE id = $1", [id, quantite]);
    }

    changements.push(`${ligne.nom ?? "Produit"} : ${ancienne} → ${quantite === 0 ? "retiré" : quantite}`);
  }

  return changements;
}




// GET /api/admin/bandes/:bandeId/saisies/:date/photos
//
// Les photos de mortalité et le vocal de santé d'une journée. Même contenu
// que chez le propriétaire, même requête — mais sans vérifier à qui
// appartient la bande : c'est tout l'objet de l'interface admin.
//
// SEDAP en a besoin avant de corriger une saisie : un chiffre de mortalité
// aberrant se juge sur les photos, pas sur le chiffre seul.
async function photosSaisieAdmin(req, res) {
  const bandeId = Number(req.params.bandeId);
  const { date } = req.params;

  if (!Number.isInteger(bandeId)) {
    return res.status(400).json({ erreur: "Identifiant de bande invalide." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ erreur: "Date attendue au format AAAA-MM-JJ." });
  }

  try {
    const { rows } = await pool.query(REQUETE_PHOTOS, [bandeId, date]);
    if (rows.length === 0) {
      return res.status(404).json({ erreur: "Aucune saisie à cette date." });
    }

    const saisie = rows[0];
    const photos = saisie.photos ?? [];
    const photosSante = saisie.photos_sante ?? [];
    const connues = await originesDesPhotos([...photos, ...photosSante]);

    res.json({
      date: saisie.date_saisie,
      libelle: libelleJour(saisie.date_saisie),
      morts: Number(saisie.mortalite),
      etat: saisie.etat ?? "bien",
      // vocal_url est nul sur les saisies antérieures à son ajout : le
      // vocal a existé, mais n'a jamais quitté le téléphone de l'ouvrier.
      aVocal: saisie.a_vocal ?? false,
      vocalUrl: saisie.vocal_url ?? null,
      photos: avecOrigine(photos, connues),
      photosSante: avecOrigine(photosSante, connues),
    });
  } catch (erreur) {
    console.error("Erreur photos de saisie (admin) :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

/**
 * SUPPRIMER UNE BANDE (demande Ndeye, 14 déc. 2026).
 *
 * Un poulailler ne peut porter qu'une bande active : tant que celle-ci
 * vit, aucune autre ne démarre. C'est voulu — on ne mène pas deux bandes
 * de front dans le même bâtiment — mais il manquait la porte de sortie.
 * Une bande créée par erreur, ou une bande de test, restait là pour
 * toujours et bloquait le poulailler.
 *
 * Pourquoi SUPPRIMER plutôt que clôturer : une bande clôturée avec des
 * sujets encore vivants dedans resterait dans les bilans, dans les
 * statistiques et dans le calcul de l'indice de conversion, avec des
 * recettes qui ne viendront jamais. Elle fausserait les moyennes de la
 * ferme sans que personne ne comprenne pourquoi.
 *
 * Les garde-fous sont ceux de la suppression d'un poulailler : un motif,
 * le numéro de la bande retapé, un refus net si de l'argent a été
 * encaissé, et une trace au journal. Seule SEDAP peut le faire.
 */
async function apercuSuppressionBande(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ erreur: "Identifiant invalide." });

  try {
    const { rows } = await pool.query(
      `SELECT b.id, b.numero, b.statut, b.poussins_recus,
              pl.nom AS poulailler, f.nom AS ferme,
              (current_date - b.date_debut::date + 1) AS jour,
              (SELECT count(*) FROM saisies_mortalite s WHERE s.bande_id = b.id) AS saisies,
              (SELECT count(*) FROM ventes v WHERE v.bande_id = b.id) AS ventes,
              (SELECT count(*) FROM pesages pe WHERE pe.bande_id = b.id) AS pesees,
              (SELECT count(*) FROM vaccinations v WHERE v.bande_id = b.id) AS traitements,
              (SELECT count(*) FROM produits_utilises pu WHERE pu.bande_id = b.id) AS sorties_stock,
              (SELECT count(*) FROM factures fa WHERE fa.bande_id = b.id) AS factures,
              (SELECT coalesce(sum(p.montant), 0) FROM paiements p
                 JOIN factures fa ON fa.id = p.facture_id
                WHERE fa.bande_id = b.id) AS paiements
         FROM bandes b
         JOIN poulaillers pl ON pl.id = b.poulailler_id
         JOIN fermes f ON f.id = pl.ferme_id
        WHERE b.id = $1`,
      [id]
    );

    const b = rows[0];
    if (!b) return res.status(404).json({ erreur: "Bande introuvable." });

    const paiements = Number(b.paiements);
    res.json({
      id: b.id,
      numero: b.numero,
      statut: b.statut,
      jour: Number(b.jour),
      poulailler: b.poulailler,
      ferme: b.ferme,
      detruit: {
        saisies: Number(b.saisies),
        ventes: Number(b.ventes),
        pesees: Number(b.pesees),
        traitements: Number(b.traitements),
        sortiesStock: Number(b.sorties_stock),
        factures: Number(b.factures),
      },
      // Le seul motif de refus absolu : de l'argent déjà encaissé.
      bloquant: paiements > 0 ? { paiements } : null,
    });
  } catch (erreur) {
    console.error("Erreur aperçu de suppression de la bande :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

async function supprimerBande(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ erreur: "Identifiant invalide." });

  const motif = String(req.body.motif ?? "").trim();
  const confirmation = String(req.body.confirmation ?? "").trim();
  if (!motif) return res.status(400).json({ erreur: "Indiquez la raison de la suppression." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT b.id, b.numero, b.poussins_recus, pl.nom AS poulailler, f.nom AS ferme,
              (SELECT coalesce(sum(p.montant), 0) FROM paiements p
                 JOIN factures fa ON fa.id = p.facture_id
                WHERE fa.bande_id = b.id) AS paiements
         FROM bandes b
         JOIN poulaillers pl ON pl.id = b.poulailler_id
         JOIN fermes f ON f.id = pl.ferme_id
        WHERE b.id = $1
          FOR UPDATE OF b`,
      [id]
    );

    const bande = rows[0];
    if (!bande) {
      await client.query("ROLLBACK");
      return res.status(404).json({ erreur: "Bande introuvable." });
    }

    // Le numéro retapé : un clic de trop ne doit jamais suffire à
    // effacer des semaines de saisies.
    if (confirmation !== String(bande.numero)) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        erreur: `Pour confirmer, retapez le numéro de la bande : ${bande.numero}.`,
      });
    }

    if (Number(bande.paiements) > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        erreur:
          `${Number(bande.paiements).toLocaleString("fr-FR")} F ont été encaissés sur cette ` +
          `bande. Supprimer effacerait ces paiements. Traitez d'abord la facture.`,
      });
    }

    // Ce que la bande a consommé n'est PAS rendu au stock : les sacs ont
    // été ouverts, les vaccins injectés. Remettre ces quantités ferait
    // mentir le stock bien plus gravement que de les laisser sorties.
    await client.query("DELETE FROM bandes WHERE id = $1", [id]);
    await client.query("COMMIT");

    parAdmin(req, {
      action: "bande_supprimee",
      cibleType: "bande",
      cibleId: id,
      details: {
        motif,
        numero: bande.numero,
        poulailler: bande.poulailler,
        ferme: bande.ferme,
        poussinsRecus: Number(bande.poussins_recus),
      },
    });

    res.json({
      supprime: id,
      numero: bande.numero,
      message:
        `La bande n°${bande.numero} a été supprimée. ${bande.poulailler} est de nouveau libre : ` +
        `le responsable peut y démarrer une bande.`,
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    console.error("Erreur suppression de la bande :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

module.exports = {
  apercuSuppressionBande,
  supprimerBande,
  corrigerBande,
  corrigerSaisie,
  saisirJourneeOubliee,
  detailBandeAdmin,
  photosSaisieAdmin,
  detailSaisieAdmin,
  LIBELLES_BANDE: LIBELLES,
};
