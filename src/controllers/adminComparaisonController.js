const pool = require("../db/pool");

// Comparer les bandes d'une ferme — demande Mengué, 27 nov. 2026.
//
// POURQUOI. SEDAP juge un responsable en mettant ses bandes côte à côte :
// celle-ci a perdu 2 % et celle-là 9 %, pourquoi ? Jusqu'ici il fallait
// ouvrir chaque bilan l'un après l'autre, noter les chiffres sur un
// papier, et les comparer de tête. Les écarts se voyaient, leur CAUSE
// jamais — un taux final ne dit pas quel jour la bande a décroché.
//
// CE QUE CET ÉCRAN AJOUTE que les bilans ne donnent pas :
//
//  - la mortalité JOUR PAR JOUR, cumulée en pourcentage. Une bande qui
//    perd 6 % au troisième jour a reçu de mauvais poussins ; une bande qui
//    perd les mêmes 6 % au vingt-huitième a été mal conduite. Le bilan
//    affiche 6 % dans les deux cas.
//
//  - les pesages face à la fourchette attendue, qui disent si la
//    croissance suit, et non seulement si les sujets sont vivants.
//
//  - les KILOS D'ALIMENT PAR SUJET SORTI. Personne ne le calcule à la
//    main, et c'est lui qui distingue un responsable qui nourrit bien d'un
//    responsable qui gaspille — deux bandes au même taux de mortalité
//    peuvent avoir coûté du simple au double en aliment.
//
// Les chiffres d'argent viennent de `bilans_bandes`, jamais d'un calcul
// refait ici : la règle de tout le dossier rapports, pour qu'un bénéfice
// ne diffère jamais entre l'écran de SEDAP et celui de son client.

const POIDS_SAC_KG = 50;

// GET /api/admin/rapports/fermes/:fermeId/comparaison
async function comparaisonBandes(req, res) {
  const fermeId = Number(req.params.fermeId);
  if (!Number.isInteger(fermeId)) {
    return res.status(400).json({ erreur: "Identifiant de ferme invalide." });
  }

  try {
    const { rows: fermes } = await pool.query(
      `SELECT f.id, f.nom, p.prenom, p.nom AS nom_proprietaire
         FROM fermes f
         LEFT JOIN proprietaires p ON p.id = f.proprietaire_id
        WHERE f.id = $1`,
      [fermeId]
    );
    const ferme = fermes[0];
    if (!ferme) return res.status(404).json({ erreur: "Ferme introuvable." });

    // Toutes les bandes de la ferme, terminées ET en cours, toutes années
    // confondues : comparer n'a de sens que sur la suite complète, et la
    // bande du moment est justement celle qu'on veut situer.
    const { rows: bandes } = await pool.query(
      `SELECT b.id, b.numero, b.statut, b.date_debut::date AS date_debut,
              b.poussins_recus, b.morts_a_larrivee,
              pl.nom AS poulailler,
              bb.date_fin::date AS date_fin, bb.duree_jours,
              bb.morts, bb.vendus, bb.taux_mortalite,
              bb.total_depenses, bb.total_recettes, bb.benefice_net,
              bb.sujets_sans_prix, bb.receptions_sans_prix, bb.poussins_sans_prix
         FROM bandes b
         JOIN poulaillers pl ON pl.id = b.poulailler_id
         LEFT JOIN bilans_bandes bb ON bb.bande_id = b.id
        WHERE pl.ferme_id = $1
        ORDER BY b.date_debut, b.id`,
      [fermeId]
    );

    if (bandes.length === 0) {
      return res.json({
        ferme: { id: ferme.id, nom: ferme.nom },
        bandes: [],
      });
    }

    const ids = bandes.map((b) => b.id);

    const [aliment, mortalite, pesages] = await Promise.all([
      pool.query(
        `SELECT bande_id,
                coalesce(sum(sacs), 0) * $2 + coalesce(sum(kg_supplementaires), 0) AS kg
           FROM saisies_alimentation
          WHERE bande_id = ANY($1)
          GROUP BY bande_id`,
        [ids, POIDS_SAC_KG]
      ),
      // Le jour de bande plutôt que la date : deux bandes démarrées à six
      // mois d'écart doivent se superposer sur le même axe.
      pool.query(
        `SELECT sm.bande_id,
                (sm.date_saisie - b.date_debut::date + 1) AS jour,
                sum(sm.mortalite) AS morts
           FROM saisies_mortalite sm
           JOIN bandes b ON b.id = sm.bande_id
          WHERE sm.bande_id = ANY($1)
          GROUP BY sm.bande_id, jour
          ORDER BY sm.bande_id, jour`,
        [ids]
      ),
      pool.query(
        `SELECT pe.bande_id, pe.jour_bande AS jour, pe.poids_g,
                pa.poids_min_g, pa.poids_max_g
           FROM pesages pe
           LEFT JOIN programme_actes_bande pa
                  ON pa.bande_id = pe.bande_id
                 AND pa.type = 'pesage'
                 AND pa.jour_debut = pe.jour_bande
          WHERE pe.bande_id = ANY($1)
          ORDER BY pe.bande_id, pe.jour_bande`,
        [ids]
      ),
    ]);

    const alimentParBande = new Map(aliment.rows.map((a) => [a.bande_id, Number(a.kg)]));

    const mortaliteParBande = new Map();
    for (const m of mortalite.rows) {
      const liste = mortaliteParBande.get(m.bande_id) ?? [];
      liste.push({ jour: Number(m.jour), morts: Number(m.morts) });
      mortaliteParBande.set(m.bande_id, liste);
    }

    const pesagesParBande = new Map();
    for (const p of pesages.rows) {
      const liste = pesagesParBande.get(p.bande_id) ?? [];
      liste.push({
        jour: Number(p.jour),
        poidsG: Number(p.poids_g),
        minG: p.poids_min_g === null ? null : Number(p.poids_min_g),
        maxG: p.poids_max_g === null ? null : Number(p.poids_max_g),
      });
      pesagesParBande.set(p.bande_id, liste);
    }

    const aujourdhui = new Date();

    res.json({
      ferme: {
        id: ferme.id,
        nom: ferme.nom,
        proprietaire: [ferme.prenom, ferme.nom_proprietaire].filter(Boolean).join(" ") || null,
      },
      bandes: bandes.map((b) => {
        // L'effectif de départ : ce qui est réellement entré vivant dans
        // le poulailler. C'est la base de tous les pourcentages, et elle
        // doit être la même que celle des bilans.
        const effectifInitial = Number(b.poussins_recus) - Number(b.morts_a_larrivee ?? 0);
        const alimentKg = alimentParBande.get(b.id) ?? 0;
        const vendus = Number(b.vendus ?? 0);

        // Cumul jour après jour, en pourcentage de l'effectif de départ.
        // Les morts à l'arrivée comptent au jour 1 : ils font partie de
        // ce que la bande a perdu, et les ignorer ferait démarrer toutes
        // les courbes à zéro alors que certaines commencent déjà basses.
        let cumul = Number(b.morts_a_larrivee ?? 0);
        const courbe = [];
        for (const j of mortaliteParBande.get(b.id) ?? []) {
          cumul += j.morts;
          courbe.push({
            jour: j.jour,
            morts: cumul,
            pourcentage:
              effectifInitial > 0 ? Math.round((cumul / effectifInitial) * 1000) / 10 : 0,
          });
        }

        const jourActuel =
          b.statut === "terminee"
            ? Number(b.duree_jours ?? 0)
            : Math.floor((aujourdhui - new Date(b.date_debut)) / 86400000) + 1;

        return {
          id: b.id,
          numero: b.numero,
          poulailler: b.poulailler,
          statut: b.statut,
          dateDebut: b.date_debut,
          dateFin: b.date_fin,
          dureeJours: b.duree_jours === null ? jourActuel : Number(b.duree_jours),
          enCours: b.statut !== "terminee",

          effectifInitial,
          morts: Number(b.morts ?? 0),
          tauxMortalite: b.taux_mortalite === null ? 0 : Number(b.taux_mortalite),
          vendus,

          alimentKg,
          alimentSacs: Math.floor(alimentKg / POIDS_SAC_KG),
          // Le chiffre que personne ne calcule à la main. Sur une bande en
          // cours il ne veut encore rien dire — rien n'est sorti — donc on
          // le laisse vide plutôt que d'afficher un nombre énorme.
          kgParSujet:
            vendus > 0 && alimentKg > 0 ? Math.round((alimentKg / vendus) * 100) / 100 : null,

          depenses: b.total_depenses === null ? 0 : Number(b.total_depenses),
          recettes: b.total_recettes === null ? 0 : Number(b.total_recettes),
          benefice: b.benefice_net === null ? 0 : Number(b.benefice_net),
          // Un bilan incomplet se dit : comparer un bénéfice amputé des
          // ramassages non chiffrés sans le signaler ferait condamner un
          // responsable pour une saisie manquante.
          chiffrageIncomplet:
            Number(b.sujets_sans_prix ?? 0) > 0 ||
            Number(b.receptions_sans_prix ?? 0) > 0 ||
            Number(b.poussins_sans_prix ?? 0) > 0,

          mortaliteParJour: courbe,
          pesages: pesagesParBande.get(b.id) ?? [],
        };
      }),
    });
  } catch (erreur) {
    console.error("Erreur comparaison des bandes :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = { comparaisonBandes };
