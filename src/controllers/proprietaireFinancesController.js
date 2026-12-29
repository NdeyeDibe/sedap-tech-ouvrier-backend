const pool = require("../db/pool");
const { REQUETE_PROGRAMME, REQUETE_STOCK } = require("./proprietaireController");
const { correctionLisible, ACTIONS_VISIBLES } = require("../utils/corrections");
const { nomStockAffiche } = require("../utils/nomsStock");
const { icaDeLaBande, dernierIcDeLaBande } = require("../services/icaBande");
const { resumeAnnuel, totalSalaires, fraisDuMois, totalFrais } =
  require("../utils/finances");

// Chaque requête part du propriétaire connecté et remonte par sa ferme :
// aucun identifiant reçu du client ne sert de point d'entrée.

// ------------------------------------------------ bilans par bande

const REQUETE_POULAILLERS_BILANS = `
  SELECT
    pl.id, pl.nom,
    pe.prenom AS ouvrier_prenom,
    count(b.id) AS nombre_bandes
  FROM poulaillers pl
  JOIN fermes f ON f.id = pl.ferme_id
  LEFT JOIN bandes b ON b.poulailler_id = pl.id
  LEFT JOIN personnel pe
    ON pe.poulailler_id = pl.id AND pe.role = 'responsable' AND pe.fin_fonction IS NULL
  WHERE f.proprietaire_id = $1
  GROUP BY pl.id, pl.nom, pe.prenom
  ORDER BY pl.id
`;

async function poulaillersBilans(req, res) {
  try {
    const { rows } = await pool.query(REQUETE_POULAILLERS_BILANS, [
      req.utilisateur.id,
    ]);

    res.json(
      rows.map((p) => ({
        id: p.id,
        nom: p.nom,
        ouvrier: p.ouvrier_prenom,
        nombreBandes: Number(p.nombre_bandes),
      }))
    );
  } catch (erreur) {
    console.error("Erreur poulaillers bilans :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

const REQUETE_BANDES_POULAILLER = `
  SELECT bb.*
    FROM bilans_bandes bb
    JOIN poulaillers pl ON pl.id = bb.poulailler_id
    JOIN fermes f ON f.id = pl.ferme_id
   WHERE f.proprietaire_id = $1 AND pl.id = $2
   ORDER BY bb.numero DESC
`;

// Un bilan est complet quand plus aucun prix ne manque : sujets ramassés
// pas encore détaillés, réceptions payées par le propriétaire pas encore
// chiffrées, poussins sans prix (019). Tant qu'il en manque, le bénéfice
// affiché serait faux : l'écran montre alors un bilan provisoire et la liste
// de ce qu'il reste à chiffrer.
const bilanComplet = (b) =>
  Number(b.sujets_sans_prix) === 0 &&
  Number(b.receptions_sans_prix) === 0 &&
  b.poussins_sans_prix !== true;

/**
 * TOUTES LES BANDES DE LA FERME, À PLAT (réorganisation du 16 déc. 2026).
 *
 * Pour atteindre une bande, il fallait jusqu'ici passer par un
 * poulailler, puis « Voir détail », puis la bande : trois niveaux pour
 * l'objet central du métier, et c'est la première cause du désordre
 * signalé par les éleveurs. Cet écran les pose toutes sur une seule
 * liste, en cours d'un côté, clôturées de l'autre.
 *
 * Le nom du poulailler accompagne chaque bande : à plat, « Bande n°1 »
 * ne suffit plus à savoir de laquelle on parle.
 */
async function bandesDeLaFerme(req, res) {
  try {
    const { rows } = await pool.query(
      `SELECT bb.*, pl.nom AS poulailler_nom,
              b.poussins_recus, b.morts_a_larrivee, b.souche, b.poids_reception_g,
              (current_date - bb.date_debut::date + 1) AS jour_actuel
         FROM bilans_bandes bb
         JOIN bandes b ON b.id = bb.bande_id
         JOIN poulaillers pl ON pl.id = bb.poulailler_id
         JOIN fermes f ON f.id = pl.ferme_id
        WHERE f.proprietaire_id = $1
        ORDER BY bb.statut = 'terminee', bb.date_debut DESC`,
      [req.utilisateur.id]
    );

    // L'indice de conversion n'est calculé que pour les bandes en cours :
    // c'est là qu'il sert à corriger le tir. Une bande close se juge sur
    // son bénéfice, qui est déjà dans la ligne.
    const bandes = await Promise.all(
      rows.map(async (b) => {
        const vivants =
          Number(b.poussins_recus) - Number(b.morts_a_larrivee ?? 0) -
          Number(b.morts ?? 0) - Number(b.vendus ?? 0);

        const indice =
          b.statut === "terminee" ? null : await dernierIcDeLaBande(pool, b);

        return {
          id: b.bande_id,
          numero: b.numero,
          poulaillerId: b.poulailler_id,
          poulailler: b.poulailler_nom,
          statut: b.statut,
          jour: b.statut === "terminee" ? null : Number(b.jour_actuel),
          dureeJours: Number(b.duree_jours),
          poussinsRecus: Number(b.poussins_recus),
          vivants,
          morts: Number(b.morts ?? 0),
          mortalite: b.taux_mortalite ? Number(b.taux_mortalite) : 0,
          beneficeNet: b.statut === "terminee" ? Number(b.benefice_net) : null,
          complet: bilanComplet(b),
          ic: indice,
        };
      })
    );

    res.json(bandes);
  } catch (erreur) {
    console.error("Erreur liste des bandes :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

/**
 * UNE bande, pour son écran de détail (canevas écran 3, Mengué 17 déc.
 * 2026). Le propriétaire qui touche une bande tombait jusqu'ici sur son
 * bilan ; il arrive maintenant sur la bande elle-même, et choisit
 * ensuite ce qu'il veut voir.
 *
 * Les indicateurs clés sont ceux qu'elle a listés : sujets vivants,
 * morts, indice de conversion, poids moyen, jour du cycle.
 */
/**
 * Grammes pris par jour entre les deux dernières pesées. Null tant
 * qu'il n'y en a qu'une : une croissance ne se déduit pas d'un seul
 * point, et inventer « 0 g/j » ferait croire à un arrêt de croissance.
 */
function croissanceEntrePesees(pesees) {
  if (!Array.isArray(pesees) || pesees.length < 2) return null;

  const [recente, precedente] = pesees;
  const jours = recente.jour_bande - precedente.jour_bande;
  if (jours <= 0) return null;

  return Math.round((recente.poids_g - precedente.poids_g) / jours);
}

async function uneBande(req, res) {
  try {
    const { rows } = await pool.query(
      `SELECT bb.*, pl.nom AS poulailler_nom,
              b.poussins_recus, b.morts_a_larrivee, b.souche,
              -- SANS CE CHAMP, PAS D'INDICE : le calcul part du poids des
              -- poussins à la réception, et il n'est pas dans la vue des
              -- bilans. Oublié ici le 17 déc., l'écran affichait donc
              -- toujours « — », quelles que soient les pesées faites
              -- (trouvé le 29 déc. 2026).
              b.poids_reception_g,
              (current_date - bb.date_debut::date + 1) AS jour_actuel,
              -- La dernière pesée connue : c'est le poids que le
              -- propriétaire cite au téléphone quand on lui demande où
              -- en est sa bande.
              (SELECT json_build_object('jour', pe.jour_bande, 'poidsG', pe.poids_g)
                 FROM pesages pe WHERE pe.bande_id = bb.bande_id
                ORDER BY pe.jour_bande DESC LIMIT 1) AS derniere_pesee,
              -- La CROISSANCE en grammes par jour (canevas Mengué, écran
              -- 3). Elle se lit entre les deux dernières pesées : c'est
              -- ce que les poulets ont pris récemment, pas depuis le
              -- premier jour — une moyenne depuis J1 lisserait justement
              -- le ralentissement qu'on cherche à voir.
              (SELECT json_agg(x) FROM (
                 SELECT pe.jour_bande, pe.poids_g FROM pesages pe
                  WHERE pe.bande_id = bb.bande_id
                  ORDER BY pe.jour_bande DESC LIMIT 2) x) AS deux_pesees,
              -- Le programme sait déjà ce qui est en retard : c'est la
              -- vue qui porte la règle, pas ce contrôleur.
              (SELECT count(*) FROM programme_bandes pb
                WHERE pb.bande_id = bb.bande_id) AS actes_total,
              (SELECT count(*) FROM programme_bandes pb
                WHERE pb.bande_id = bb.bande_id AND pb.en_retard) AS actes_en_retard
         FROM bilans_bandes bb
         JOIN bandes b ON b.id = bb.bande_id
         JOIN poulaillers pl ON pl.id = bb.poulailler_id
         JOIN fermes f ON f.id = pl.ferme_id
        WHERE f.proprietaire_id = $1 AND bb.bande_id = $2`,
      [req.utilisateur.id, req.params.bandeId]
    );

    const b = rows[0];
    if (!b) return res.status(404).json({ erreur: "Bande introuvable." });

    // Le programme part avec la bande : l'écran Santé et vaccination lit
    // la même réponse plutôt que de redemander au serveur.
    const [programme, stock] = await Promise.all([
      pool.query(REQUETE_PROGRAMME, [b.bande_id]),
      // Le stock restant appartient au POULAILLER, pas à la bande — mais
      // c'est la bande en cours qui le consomme, et c'est donc depuis
      // elle qu'on vient le voir (Mengué, 29 déc. 2026).
      pool.query(REQUETE_STOCK, [b.poulailler_id]),
    ]);

    const vivants =
      Number(b.poussins_recus) - Number(b.morts_a_larrivee ?? 0) -
      Number(b.morts ?? 0) - Number(b.vendus ?? 0);

    res.json({
      id: b.bande_id,
      numero: b.numero,
      poulaillerId: b.poulailler_id,
      poulailler: b.poulailler_nom,
      souche: b.souche,
      statut: b.statut,
      dateDebut: b.date_debut,
      dateFin: b.date_fin,
      jour: b.statut === "terminee" ? null : Number(b.jour_actuel),
      dureeJours: Number(b.duree_jours),
      poussinsRecus: Number(b.poussins_recus),
      vivants,
      vendus: Number(b.vendus ?? 0),
      morts: Number(b.morts ?? 0),
      mortalite: b.taux_mortalite ? Number(b.taux_mortalite) : 0,
      // L'indice ne vaut que sur une bande en cours : une bande close se
      // juge sur son bénéfice.
      ic: b.statut === "terminee" ? null : await dernierIcDeLaBande(pool, b),
      dernierePesee: b.derniere_pesee,
      croissanceGParJour: croissanceEntrePesees(b.deux_pesees),
      stock: stock.rows.map((p) => ({
        produit: p.produit_id,
        variante: p.variante_id,
        nom: nomStockAffiche(p.produit_id, p.nom),
        unite: p.unite,
        quantite: Number(p.quantite),
      })),
      actesTotal: Number(b.actes_total),
      actesEnRetard: Number(b.actes_en_retard),
      beneficeNet: Number(b.benefice_net),
      totalRecettes: Number(b.total_recettes),
      complet: bilanComplet(b),
      programme: programme.rows.map((p) => ({
        nom: p.nom,
        type: p.type,
        jourDebut: p.jour_debut,
        jourFin: p.jour_fin,
        confirme: p.confirme,
        dateFaite: p.date_faite,
        enRetard: p.en_retard,
        joursFaits: p.jours_faits ?? null,
        poidsMesureG: p.poids_mesure_g === null ? null : Number(p.poids_mesure_g),
        poidsMinG: p.poids_min_g === null ? null : Number(p.poids_min_g),
        poidsMaxG: p.poids_max_g === null ? null : Number(p.poids_max_g),
        dansFourchette: p.dans_fourchette,
      })),
    });
  } catch (erreur) {
    console.error("Erreur détail d'une bande :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

async function historiqueBandes(req, res) {
  const { poulaillerId } = req.params;

  try {
    const { rows } = await pool.query(REQUETE_BANDES_POULAILLER, [
      req.utilisateur.id,
      poulaillerId,
    ]);

    res.json(
      rows.map((b) => ({
        id: b.bande_id,
        numero: b.numero,
        statut: b.statut,
        dureeJours: Number(b.duree_jours),
        // Le bilan n'a de sens qu'une fois la bande close : tant que la
        // vente court, dépenses et recettes bougent encore chaque jour.
        beneficeNet: b.statut === "terminee" ? Number(b.benefice_net) : null,
        complet: bilanComplet(b),
        mortalite: b.taux_mortalite ? Number(b.taux_mortalite) : 0,
      }))
    );
  } catch (erreur) {
    console.error("Erreur historique des bandes :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// ------------------------------------------------ détail d'un bilan

// Une seule table de libellés pour toute la plateforme : la copie qui
// vivait ici avait pris du retard et affichait « desinfectant » et
// « anticoccidien » en brut au propriétaire (relevé le 14 déc. 2026).
const { LIBELLE_POSTE } = require("./proprietaireController");

async function detailBilan(req, res) {
  const { bandeId } = req.params;

  try {
    const { rows } = await pool.query(
      `SELECT bb.*, pl.nom AS poulailler_nom,
              b.poussins_recus, b.morts_a_larrivee, b.poussins_commandes,
              b.poussins_paye_par, b.prix_unitaire_poussin,
              -- De quoi calculer l'indice de conversion : la souche
              -- donne l'objectif, le poids d'arrivée donne le gain.
              b.souche, b.poids_reception_g
         FROM bilans_bandes bb
         JOIN bandes b ON b.id = bb.bande_id
         JOIN poulaillers pl ON pl.id = bb.poulailler_id
         JOIN fermes f ON f.id = pl.ferme_id
        WHERE bb.bande_id = $1 AND f.proprietaire_id = $2`,
      [bandeId, req.utilisateur.id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ erreur: "Bilan introuvable." });
    }

    const bilan = rows[0];

    const [
      depenses,
      ventes,
      corrections,
      programme,
      alimentTotal,
      produitsUtilises,
      receptionsDetail,
      alimentParJour,
      produitsParJour,
      autresDepenses,
    ] = await Promise.all([
      pool.query(
        // Les poussins ont leur propre ligne en tête du bilan (reception).
        `SELECT poste, quantite, cout FROM depenses_bandes
          WHERE bande_id = $1 AND poste <> 'poussins' ORDER BY poste`,
        [bandeId]
      ),
      // Le registre : ventes à la ferme, et lignes de détail des ramassages.
      // Un lot brut n'y figure pas — il n'a pas encore de prix.
      pool.query(
        `SELECT v.nom_client AS client, v.telephone_client AS telephone,
                v.quantite, v.prix_unitaire, v.date_vente AS date,
                v.auteur_type, NULL::text AS ramasseur
           FROM ventes v
          WHERE v.bande_id = $1 AND v.type_vente = 'ferme'
          UNION ALL
         SELECT d.nom_client, d.telephone_client,
                d.quantite, d.prix_unitaire, d.cree_le,
                'proprietaire', v.nom_client
           FROM ventes_details d
           JOIN ventes v ON v.id = d.vente_id
          WHERE v.bande_id = $1
          ORDER BY date DESC`,
        [bandeId]
      ),
      // Corrections faites par SEDAP sur cette bande. Le propriétaire doit
      // les voir : ce sont ses chiffres et son argent. Une correction
      // silencieuse qu'il découvre plus tard, c'est la confiance dans
      // l'appli qui tombe (décision Ndeye, sept. 2026).
      pool.query(
        `SELECT cree_le, action, details
           FROM journal_activite
          WHERE bande_id = $1
            AND action = ANY($2)
          ORDER BY cree_le DESC
          LIMIT 10`,
        [bandeId, ACTIONS_VISIBLES]
      ),
      // La PRODUCTION, et plus seulement l'argent (demande Mengué,
      // 27 nov. 2026). Une fois la bande close, le propriétaire n'avait
      // plus aucun écran où relire ce qui s'était passé dans son
      // poulailler : son détail poulailler ne montre que la bande en
      // cours, et ce bilan ne parlait que de francs. Les trois requêtes
      // qui suivent sont exactement celles de la fiche admin — même
      // source, donc pas d'écart possible entre ce qu'il lit et ce que
      // SEDAP lui dit au téléphone.
      pool.query(REQUETE_PROGRAMME, [bandeId]),
      pool.query(
        `SELECT type_aliment,
                coalesce(sum(sacs), 0)               AS sacs,
                coalesce(sum(kg_supplementaires), 0) AS kg
           FROM saisies_alimentation
          WHERE bande_id = $1
          GROUP BY type_aliment
          ORDER BY CASE type_aliment
                     WHEN 'demarrage'  THEN 1
                     WHEN 'croissance' THEN 2
                     WHEN 'finition'   THEN 3
                     ELSE 4
                   END`,
        [bandeId]
      ),
      pool.query(
        `SELECT coalesce(sp.nom, sa.nom) AS nom,
                sp.produit_id            AS produit_id,
                sp.unite                 AS unite,
                sum(pu.quantite)         AS quantite,
                max(pu.date_saisie)      AS derniere,
                count(*)                 AS sorties
           FROM produits_utilises pu
           LEFT JOIN stock_produits sp        ON sp.id = pu.stock_produit_id
           LEFT JOIN stock_autres_produits sa ON sa.id = pu.stock_autre_produit_id
          WHERE pu.bande_id = $1
          GROUP BY 1, 2, 3
          ORDER BY 1`,
        [bandeId]
      ),

      // LE DÉTAIL, LIGNE À LIGNE (Mengué, 24 déc. 2026). Les trois
      // requêtes qui suivent répondent à « quel jour, quelle quantité ».
      // Un total par poste dit ce qu'on a dépensé ; il ne dit pas si
      // l'aliment est parti régulièrement ou d'un coup, ni quel jour un
      // produit a été utilisé. C'est ce détail que SEDAP lit sur sa
      // fiche bande, et que le propriétaire n'avait pas.
      pool.query(
        `SELECT r.poste, r.nom, r.unite, r.quantite, r.prix_unitaire,
                r.date_reception, r.provenance,
                (r.quantite * coalesce(r.prix_unitaire, 0)) AS cout
           FROM receptions_ferme r
          WHERE r.bande_id = $1 AND r.poste <> 'poussins'
          ORDER BY r.poste, r.date_reception`,
        [bandeId]
      ),
      pool.query(
        `SELECT type_aliment, date_saisie,
                coalesce(sacs, 0)               AS sacs,
                coalesce(kg_supplementaires, 0) AS kg
           FROM saisies_alimentation
          WHERE bande_id = $1
            AND (coalesce(sacs, 0) > 0 OR coalesce(kg_supplementaires, 0) > 0)
          ORDER BY date_saisie`,
        [bandeId]
      ),
      pool.query(
        `SELECT coalesce(sp.nom, sa.nom) AS nom,
                sp.produit_id AS produit_id,
                sp.unite      AS unite,
                pu.date_saisie,
                pu.quantite
           FROM produits_utilises pu
           LEFT JOIN stock_produits sp        ON sp.id = pu.stock_produit_id
           LEFT JOIN stock_autres_produits sa ON sa.id = pu.stock_autre_produit_id
          WHERE pu.bande_id = $1
          ORDER BY 1, pu.date_saisie`,
        [bandeId]
      ),

      // Déplumage, glace, transport : les dépenses engagées pour cette
      // bande, avec l'heure et l'auteur. Le propriétaire doit les voir
      // comme le responsable les voit, sinon aucun des deux ne peut
      // repérer qu'ils ont saisi la même chose (Ndeye, 29 déc. 2026).
      pool.query(
        `SELECT f.id, f.description, f.montant, f.date_depense, f.categorie,
                f.cree_le,
                f.saisi_par_ouvrier_id IS NOT NULL AS par_le_responsable
           FROM frais f
          WHERE f.bande_id = $1
          ORDER BY f.cree_le DESC`,
        [bandeId]
      ),
    ]);

    // Le même indice que celui de SEDAP, par le même service : le
    // propriétaire paie l'aliment, c'est le chiffre qui lui dit s'il en
    // a pour son argent.
    const ica = await icaDeLaBande(pool, bilan);

    // Loyer, bâtiment, matériel : ce que la bande porte des charges de
    // la ferme (16 déc. 2026). Détaillé, parce qu'un total sans ses
    // lignes ne se vérifie pas.
    // Les dépenses saisies à la main (déplumage, glace, transport)
    // passent par la même vue : on leur ajoute l'heure de saisie et son
    // auteur, que les charges calculées n'ont pas (Ndeye, 29 déc. 2026).
    const charges = await pool.query(
      `SELECT c.origine, c.type, c.nom, c.montant,
              f.cree_le,
              CASE WHEN c.origine = 'frais'
                   THEN f.saisi_par_ouvrier_id IS NOT NULL END AS par_le_responsable
         FROM charges_bandes c
         LEFT JOIN frais f ON c.origine = 'frais' AND f.id = c.source_id
        WHERE c.bande_id = $1
        ORDER BY c.origine, c.type, c.nom`,
      [bandeId]
    );

    res.json({
      bandeId: Number(bandeId),
      ica,
      poulaillerId: bilan.poulailler_id,
      poulailler: bilan.poulailler_nom,
      numero: bilan.numero,
      statut: bilan.statut,
      dureeJours: Number(bilan.duree_jours),

      beneficeNet: Number(bilan.benefice_net),
      totalDepenses: Number(bilan.total_depenses),
      totalRecettes: Number(bilan.total_recettes),
      // Comptées à part des achats de stock : ce n'est pas de l'argent
      // sorti pendant la bande, c'est sa part d'un loyer ou d'un
      // investissement. Le bénéfice, lui, les déduit comme le reste.
      chargesFerme: Number(bilan.total_charges_ferme ?? 0),
      detailChargesFerme: charges.rows.map((c) => ({
        origine: c.origine,
        type: c.type,
        nom: c.nom,
        montant: Number(c.montant),
        creeLe: c.cree_le,
        parLeResponsable: c.par_le_responsable,
      })),
      sujetsSansPrix: Number(bilan.sujets_sans_prix),
      // Réceptions sans prix : le total des dépenses est incomplet tant
      // qu'elles ne sont pas chiffrées.
      receptionsSansPrix: Number(bilan.receptions_sans_prix),
      poussinsSansPrix: bilan.poussins_sans_prix === true,
      complet: bilanComplet(bilan),

      mortalite: {
        sujets: Number(bilan.morts),
        pourcentage: bilan.taux_mortalite ? Number(bilan.taux_mortalite) : 0,
      },

      // Vendus et restants : sans eux, le résultat d'une bande en cours
      // est illisible (Mengué, 24 déc. 2026). On achète tout au début et
      // on vend à la fin : à mi-vente, le chiffre est négatif alors que
      // la bande se passe bien. Dire « 1 000 vendus, 3 000 restent à
      // vendre » rend la perte provisoire compréhensible.
      sujets: {
        vendus: Number(bilan.vendus ?? 0),
        restants:
          Number(bilan.poussins_recus ?? 0) -
          Number(bilan.morts_a_larrivee ?? 0) -
          Number(bilan.morts ?? 0) -
          Number(bilan.vendus ?? 0),
      },

      programme: programme.rows.map((p) => ({
        nom: p.nom,
        type: p.type,
        jourDebut: p.jour_debut,
        jourFin: p.jour_fin,
        confirme: p.confirme,
        dateFaite: p.date_faite,
        enRetard: p.en_retard,
        poidsMesureG: p.poids_mesure_g === null ? null : Number(p.poids_mesure_g),
        poidsMinG: p.poids_min_g === null ? null : Number(p.poids_min_g),
        poidsMaxG: p.poids_max_g === null ? null : Number(p.poids_max_g),
        dansFourchette: p.dans_fourchette,
      })),

      alimentTotal: alimentTotal.rows.map((a) => ({
        type: a.type_aliment,
        sacs: Number(a.sacs),
        kg: Number(a.kg),
      })),

      // Le détail rattaché à sa catégorie : l'écran le replie sous le
      // total, il n'a donc pas à le regrouper lui-même.
      receptionsDetail: receptionsDetail.rows.map((r) => ({
        poste: r.poste,
        nom: nomStockAffiche(r.poste, r.nom) || r.nom,
        unite: r.unite,
        quantite: Number(r.quantite),
        prixUnitaire: r.prix_unitaire === null ? null : Number(r.prix_unitaire),
        cout: Number(r.cout),
        date: r.date_reception,
        provenance: r.provenance,
      })),

      alimentParJour: alimentParJour.rows.map((a) => ({
        type: a.type_aliment,
        date: a.date_saisie,
        sacs: Number(a.sacs),
        kg: Number(a.kg),
      })),

      produitsParJour: produitsParJour.rows.map((p) => ({
        nom: nomStockAffiche(p.produit_id, p.nom) || "Sans nom",
        produitId: p.produit_id,
        unite: p.unite,
        date: p.date_saisie,
        quantite: Number(p.quantite),
      })),

      autresDepenses: autresDepenses.rows.map((d) => ({
        id: d.id,
        description: d.description,
        categorie: d.categorie,
        montant: Number(d.montant),
        date: d.date_depense,
        creeLe: d.cree_le,
        parLeResponsable: d.par_le_responsable,
      })),

      produitsUtilises: produitsUtilises.rows.map((p) => ({
        // « Pot 1 kg » existe en vitamines, en antistress et en
        // anticoccidien : seul, il ne dit pas ce qui est sorti du stock.
        nom: nomStockAffiche(p.produit_id, p.nom) || "Sans nom",
        produitId: p.produit_id,
        unite: p.unite,
        quantite: Number(p.quantite),
        sorties: Number(p.sorties),
        derniere: p.derniere,
      })),

      // Coût des poussins : commandés × prix (ce que facture le couvoir),
      // reçus à défaut — même calcul que la vue receptions_ferme (019).
      reception: (() => {
        const factures = Number(bilan.poussins_commandes ?? bilan.poussins_recus);
        const prix =
          bilan.prix_unitaire_poussin === null ? null : Number(bilan.prix_unitaire_poussin);
        return {
          recus: Number(bilan.poussins_recus),
          mortsArrivee: Number(bilan.morts_a_larrivee),
          factures,
          payePar: bilan.poussins_paye_par,
          prixUnitaire: prix,
          cout: prix === null ? 0 : factures * prix,
        };
      })(),

      depenses: depenses.rows.map((d) => ({
        poste: d.poste,
        libelle: LIBELLE_POSTE[d.poste] ?? d.poste,
        quantite: Number(d.quantite),
        cout: Number(d.cout),
      })),

      ventes: ventes.rows.map((v) => ({
        client: v.client,
        telephone: v.telephone,
        quantite: Number(v.quantite),
        prixUnitaire: Number(v.prix_unitaire),
        montant: Number(v.quantite) * Number(v.prix_unitaire),
        date: v.date,
        auteur: v.auteur_type,
        ramasseur: v.ramasseur,
      })),

      // Ce que SEDAP a corrigé sur cette bande, avec l'ancienne et la
      // nouvelle valeur. Vide dans l'immense majorité des cas.
      corrections: corrections.rows.map(correctionLisible),
    });
  } catch (erreur) {
    console.error("Erreur détail du bilan :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// ------------------------------------------------ charges mensuelles

async function fermeDu(proprietaireId) {
  const { rows } = await pool.query(
    "SELECT id, nom FROM fermes WHERE proprietaire_id = $1",
    [proprietaireId]
  );
  return rows[0] ?? null;
}

async function chargesMensuelles(req, res) {
  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const [personnel, frais] = await Promise.all([
      pool.query(
        // Le nom de famille d'un responsable vit dans son compte, pas dans
        // `personnel` qui n'en garde que le prénom. Il est remonté ici pour
        // que le propriétaire puisse le corriger comme le reste.
        `SELECT pe.id, pe.role, pe.prenom, pe.telephone, pe.salaire,
                pe.prise_fonction, pe.poulailler_id, pl.nom AS poulailler_nom,
                o.nom AS compte_nom
           FROM personnel pe
           LEFT JOIN poulaillers pl ON pl.id = pe.poulailler_id
           LEFT JOIN ouvriers o     ON o.id = pe.ouvrier_id
          WHERE pe.ferme_id = $1 AND pe.fin_fonction IS NULL
          ORDER BY pe.role, pe.id`,
        [ferme.id]
      ),
      pool.query(
        `SELECT f.id, f.description, f.montant, f.date_depense,
                f.poulailler_id, pl.nom AS poulailler_nom
           FROM frais f
           LEFT JOIN poulaillers pl ON pl.id = f.poulailler_id
          WHERE f.ferme_id = $1
          ORDER BY f.date_depense DESC`,
        [ferme.id]
      ),
    ]);

    const maintenant = new Date();
    const duMois = fraisDuMois(
      frais.rows,
      maintenant.getFullYear(),
      maintenant.getMonth()
    );

    res.json({
      ouvriers: personnel.rows.map((p) => ({
        id: p.id,
        role: p.role,
        prenom: p.prenom,
        // Nul pour un ouvrier simple : lui n'a pas de compte.
        nom: p.compte_nom ?? null,
        telephone: p.telephone,
        // Nul tant que le propriétaire ne l'a pas fixé : le compte du
        // responsable existe déjà, mais ne pèse pas encore.
        salaire: p.salaire === null ? null : Number(p.salaire),
        priseFonction: p.prise_fonction,
        poulaillerId: p.poulailler_id,
        poulailler: p.poulailler_nom,
      })),
      totalSalaires: totalSalaires(personnel.rows),

      fraisDuMois: duMois.map((f) => ({
        id: f.id,
        description: f.description,
        montant: Number(f.montant),
        date: f.date_depense,
        poulaillerId: f.poulailler_id,
        poulailler: f.poulailler_nom,
      })),
      totalFrais: totalFrais(duMois),
    });
  } catch (erreur) {
    console.error("Erreur charges mensuelles :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// -------------------------------------------------- résumé annuel

/**
 * LE MOIS, VU COMME DE L'ARGENT QUI ENTRE ET QUI SORT — canevas écran 5
 * (Mengué, 17 déc. 2026).
 *
 * Le reste de l'application raisonne par BANDE : ce qu'a coûté la bande
 * n°4, ce qu'elle a rapporté. Un propriétaire se demande aussi, le
 * 30 du mois, ce qui est entré et ce qui est sorti depuis le 1er —
 * deux bandes peuvent courir en même temps, et la question n'a alors
 * aucune réponse dans les bilans.
 *
 * Les catégories sont celles du bilan d'une bande, volontairement :
 * « Aliments » doit vouloir dire la même chose aux deux endroits.
 */
/**
 * Les ventes d'un mois, sous les trois formes qu'elles prennent.
 *
 * Une vente à la ferme est chiffrée tout de suite. Un ramassage part
 * sans prix, et se chiffre ensuite client par client dans
 * `ventes_details` — c'est là que vit l'argent d'un lot. Un lot pas
 * encore détaillé n'a pas de recette, seulement des sujets en attente
 * de prix.
 *
 * Les lignes de détail sont datées du jour du RAMASSAGE, pas du jour où
 * le prix a été renseigné : sinon une vente de novembre chiffrée en
 * décembre viendrait gonfler le mauvais mois.
 *
 * $1 = ferme, $2 = premier jour du mois.
 */
const VENTES_DU_MOIS = `
  WITH ventes_du_mois AS (
    SELECT v.nom_client, v.quantite, v.prix_unitaire, v.date_vente, v.bande_id,
           (v.quantite * coalesce(v.prix_unitaire, 0)) AS montant,
           pl.nom AS poulailler_nom, NULL::text AS ramasseur
      FROM ventes v
      JOIN bandes b ON b.id = v.bande_id
      JOIN poulaillers pl ON pl.id = b.poulailler_id
     WHERE pl.ferme_id = $1
       AND v.type_vente = 'ferme'
       AND v.date_vente >= $2::date
       AND v.date_vente < ($2::date + interval '1 month')
    UNION ALL
    SELECT d.nom_client, d.quantite, d.prix_unitaire, v.date_vente, v.bande_id,
           (d.quantite * d.prix_unitaire) AS montant,
           pl.nom, v.nom_client
      FROM ventes_details d
      JOIN ventes v ON v.id = d.vente_id
      JOIN bandes b ON b.id = v.bande_id
      JOIN poulaillers pl ON pl.id = b.poulailler_id
     WHERE pl.ferme_id = $1
       AND v.date_vente >= $2::date
       AND v.date_vente < ($2::date + interval '1 month')
  )
`;

const CATEGORIE_DU_POSTE = {
  aliment: "Aliments",
  poussins: "Poussins",
  medicament: "Méd./vaccins",
  vaccin: "Méd./vaccins",
  desinfectant: "Méd./vaccins",
};

async function financesDuMois(req, res) {
  const maintenant = new Date();
  const annee = Number(req.query.annee) || maintenant.getFullYear();
  const mois = Number(req.query.mois) || maintenant.getMonth() + 1;

  if (mois < 1 || mois > 12) {
    return res.status(400).json({ erreur: "Mois invalide." });
  }

  // Bornes du mois, en dates : [1er du mois, 1er du mois suivant[.
  const debut = `${annee}-${String(mois).padStart(2, "0")}-01`;

  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const [
      ventes,
      detailVentes,
      receptions,
      personnel,
      frais,
      locations,
      investissements,
      bandes,
    ] = await Promise.all([
        // UN RAMASSAGE RAPPORTE AUSSI (Mengué, 29 déc. 2026). Le lot part
        // sans prix et se chiffre client par client, dans
        // `ventes_details` : ne regarder que `ventes` comptait zéro sur
        // un ramassage entièrement vendu et payé. Le bilan d'une bande
        // le faisait déjà bien ; ce calcul-ci, non. Ma faute.
        pool.query(
          `${VENTES_DU_MOIS}
           SELECT coalesce(sum(montant), 0) AS total,
                  count(*) AS nombre,
                  -- Les lots partis sans prix : pas une recette, mais une
                  -- recette qui manque. Les taire ferait passer un mois
                  -- incomplet pour un mois maigre.
                  (SELECT count(*)
                     FROM ventes v
                     JOIN bandes b ON b.id = v.bande_id
                     JOIN poulaillers pl ON pl.id = b.poulailler_id
                    WHERE pl.ferme_id = $1
                      AND v.type_vente = 'ramassage'
                      AND v.date_vente >= $2::date
                      AND v.date_vente < ($2::date + interval '1 month')
                      AND v.quantite > coalesce((SELECT sum(d.quantite)
                                                   FROM ventes_details d
                                                  WHERE d.vente_id = v.id), 0)) AS sans_prix
             FROM ventes_du_mois`,
          [ferme.id, debut]
        ),
        // Le détail, pour l'onglet Recettes. Cinquante lignes suffisent :
        // au-delà, c'est le registre des ventes qu'il faut ouvrir.
        pool.query(
          `${VENTES_DU_MOIS}
           SELECT * FROM ventes_du_mois
            ORDER BY date_vente DESC
            LIMIT 50`,
          [ferme.id, debut]
        ),
        pool.query(
          `SELECT r.poste,
                  sum(r.quantite * coalesce(r.prix_unitaire, 0)) AS total,
                  count(*) FILTER (WHERE r.prix_unitaire IS NULL) AS sans_prix
             FROM receptions_ferme r
             JOIN poulaillers pl ON pl.id = r.poulailler_id
            WHERE pl.ferme_id = $1
              AND r.date_reception >= $2::date
              AND r.date_reception < ($2::date + interval '1 month')
            GROUP BY r.poste`,
          [ferme.id, debut]
        ),
        pool.query(
          `SELECT prenom, salaire, prise_fonction, fin_fonction
             FROM personnel WHERE ferme_id = $1 AND salaire > 0`,
          [ferme.id]
        ),
        pool.query(
          `SELECT coalesce(sum(montant), 0) AS total FROM frais
            WHERE ferme_id = $1
              AND date_depense >= $2::date
              AND date_depense < ($2::date + interval '1 month')`,
          [ferme.id, debut]
        ),
        pool.query(
          `SELECT nom, montant, mode FROM locations
            WHERE ferme_id = $1
              AND debut < ($2::date + interval '1 month')
              AND (fin IS NULL OR fin >= $2::date)`,
          [ferme.id, debut]
        ),
        pool.query(
          `SELECT nom, type, cout, duree_annees FROM investissements
            WHERE ferme_id = $1
              AND date_achat < ($2::date + interval '1 month')
              AND (date_achat + (duree_annees || ' years')::interval) >= $2::date`,
          [ferme.id, debut]
        ),
        pool.query(
          `SELECT count(*) AS nombre FROM bandes b
             JOIN poulaillers pl ON pl.id = b.poulailler_id
            WHERE pl.ferme_id = $1
              AND b.date_debut >= $2::date
              AND b.date_debut < ($2::date + interval '1 month')`,
          [ferme.id, debut]
        ),
      ]);

    const totaux = new Map();
    const ajouter = (categorie, montant) => {
      if (!montant) return;
      totaux.set(categorie, (totaux.get(categorie) ?? 0) + Math.round(montant));
    };

    for (const r of receptions.rows) {
      ajouter(CATEGORIE_DU_POSTE[r.poste] ?? "Autres", Number(r.total));
    }

    // Un salaire se compte en entier dès que la personne était en poste
    // dans le mois : elle a été payée, que la bande ait tourné ou non.
    const finDuMois = new Date(annee, mois, 0);
    const debutDuMois = new Date(annee, mois - 1, 1);
    for (const p of personnel.rows) {
      const entree = new Date(p.prise_fonction);
      const sortie = p.fin_fonction ? new Date(p.fin_fonction) : null;
      if (entree > finDuMois) continue;
      if (sortie && sortie < debutDuMois) continue;
      ajouter("Main d'œuvre", Number(p.salaire));
    }

    const nouvellesBandes = Number(bandes.rows[0].nombre);
    for (const l of locations.rows) {
      ajouter(
        "Loyer",
        l.mode === "mensuel" ? Number(l.montant) : Number(l.montant) * nouvellesBandes
      );
    }

    // L'amortissement du MOIS, pour tout : le matériel se répartit par
    // bande sur le bilan d'une bande, mais un mois n'est pas une bande,
    // et la dotation mensuelle est la seule lecture qui ait un sens ici.
    for (const i of investissements.rows) {
      ajouter("Amortissement", Number(i.cout) / (Number(i.duree_annees) * 12));
    }

    ajouter("Autres", Number(frais.rows[0].total));

    const ORDRE = [
      "Aliments",
      "Poussins",
      "Méd./vaccins",
      "Main d'œuvre",
      "Loyer",
      "Amortissement",
      "Autres",
    ];
    const categories = ORDRE.filter((c) => totaux.has(c)).map((c) => ({
      categorie: c,
      montant: totaux.get(c),
    }));

    const entrees = Math.round(Number(ventes.rows[0].total));
    const sorties = categories.reduce((t, c) => t + c.montant, 0);
    const receptionsSansPrix = receptions.rows.reduce(
      (t, r) => t + Number(r.sans_prix),
      0
    );

    res.json({
      annee,
      mois,
      entrees,
      sorties,
      solde: entrees - sorties,
      categories,
      ventes: {
        nombre: Number(ventes.rows[0].nombre),
        sansPrix: Number(ventes.rows[0].sans_prix),
        detail: detailVentes.rows.map((v) => ({
          client: v.nom_client,
          quantite: Number(v.quantite),
          prixUnitaire: v.prix_unitaire === null ? null : Number(v.prix_unitaire),
          montant: Number(v.montant),
          date: v.date_vente,
          bandeId: v.bande_id,
          poulailler: v.poulailler_nom,
          // Le ramasseur par qui la vente est passée, s'il y en a un.
          ramasseur: v.ramasseur,
        })),
      },
      // De quoi dire honnêtement « il manque des prix » plutôt que de
      // présenter un solde faux avec l'aplomb d'un chiffre juste.
      receptionsSansPrix,
    });
  } catch (erreur) {
    console.error("Erreur finances du mois :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

async function resumeAnnuelFerme(req, res) {
  const annee = Number(req.query.annee) || new Date().getFullYear();

  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const [bandes, personnel, frais] = await Promise.all([
      // Les bandes EN COURS comptent aussi (Mengué, 17 déc. 2026).
      // N'additionner que les bandes closes affichait 0 recette à qui
      // avait déjà commencé à vendre : le propriétaire voyait ses
      // dépenses en rouge en face d'un zéro, alors que l'argent rentrait.
      // Le total d'une bande en cours est provisoire, pas faux — il se
      // fige à la clôture.
      pool.query(
        `SELECT bb.benefice_net, bb.total_recettes, bb.total_depenses,
                bb.total_charges_ferme, bb.statut
           FROM bilans_bandes bb
           JOIN poulaillers pl ON pl.id = bb.poulailler_id
          WHERE pl.ferme_id = $1
            AND extract(year FROM COALESCE(bb.date_fin, now())) = $2`,
        [ferme.id, annee]
      ),
      pool.query(
        "SELECT salaire, prise_fonction, fin_fonction FROM personnel WHERE ferme_id = $1",
        [ferme.id]
      ),
      pool.query(
        "SELECT montant, date_depense FROM frais WHERE ferme_id = $1",
        [ferme.id]
      ),
    ]);

    const maintenant = new Date();
    const jusquAuMois =
      annee === maintenant.getFullYear() ? maintenant.getMonth() : 11;

    const resume = resumeAnnuel({
      bandes: bandes.rows,
      personnel: personnel.rows,
      frais: frais.rows,
      annee,
      jusquAuMois,
    });

    res.json({ annee, ...resume });
  } catch (erreur) {
    console.error("Erreur résumé annuel :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = {
  bandesDeLaFerme,
  financesDuMois,
  uneBande,
  poulaillersBilans,
  historiqueBandes,
  detailBilan,
  chargesMensuelles,
  resumeAnnuelFerme,
};
