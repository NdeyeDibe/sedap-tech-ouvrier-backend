const pool = require("../db/pool");
const { dernierIcDeLaBande } = require("../services/icaBande");
const { nomStockAffiche } = require("../utils/nomsStock");
const { correctionLisible, ACTIONS_VISIBLES } = require("../utils/corrections");
const { joursDeLaBande } = require("../services/joursSaisie");
const {
  chargerFerme,
  alertesDeLaFerme,
  ouvrierDe,
} = require("../services/alertesFerme");
const { etatPoulailler } = require("../services/verrou");

// Les requêtes d'état (effectifs, saisies du jour, stock) et le calcul des
// alertes vivent dans services/alertesFerme.js : la surveillance qui envoie
// les notifications s'en sert aussi, et doit dire exactement la même chose.

/**
 * Ce que le propriétaire a besoin de savoir de sa facture, et rien de plus.
 *
 * On ne lui renvoie ni le détail des encaissements, ni le motif interne
 * d'un délai accordé : ce sont des informations de gestion SEDAP. Il voit
 * ce qu'il doit, pour quelle bande, jusqu'à quand, et où il en est.
 */
function resumerPaiement(etat) {
  if (!etat || etat.etape === "a_jour" || etat.etape === "a_fixer") {
    return { etape: "a_jour" };
  }
  return {
    etape: etat.etape,
    montant: etat.facture?.montant ?? null,
    reste: etat.reste,
    resteTotal: etat.resteTotal ?? etat.reste,
    bandeNumero: etat.facture?.bandeNumero ?? null,
    echeance: etat.echeance,
    verrouilleLe: etat.verrouilleLe,
    delaiAccorde: etat.delaiAccorde,
  };
}

async function tableauDeBord(req, res) {
  try {
    const lignes = await chargerFerme(req.utilisateur.id);

    // Combien de cycles en cours, combien derrière lui. Compté sur toute
    // la ferme, bandes closes comprises : c'est l'historique du
    // propriétaire, pas l'activité du jour.
    const compteurs = await pool.query(
      `SELECT count(*) FILTER (WHERE b.statut = 'en_cours') AS en_cours,
              count(*) FILTER (WHERE b.statut = 'terminee') AS cloturees
         FROM bandes b
         JOIN poulaillers pl ON pl.id = b.poulailler_id
         JOIN fermes f ON f.id = pl.ferme_id
        WHERE f.proprietaire_id = $1`,
      [req.utilisateur.id]
    );

    // L'état de paiement de chaque poulailler. Le propriétaire doit voir
    // sa facture et son échéance AVANT que le verrou ne tombe : une
    // suspension qui arrive sans prévenir serait vécue comme une panne,
    // et c'est SEDAP qu'on appellerait.
    //
    // Poulailler par poulailler, jamais pour le compte entier : celui qui
    // a payé trois de ses quatre poulaillers continue de suivre ces
    // trois-là normalement.
    const paiements = new Map(
      await Promise.all(
        lignes.map(async (l) => [l.poulailler_id, await etatPoulailler(l.poulailler_id)])
      )
    );

    const poulaillers = lignes.map((ligne) => {
      const paiement = resumerPaiement(paiements.get(ligne.poulailler_id));
      if (!ligne.bande_id) {
        return {
          id: ligne.poulailler_id,
          nom: ligne.poulailler_nom,
          bandeActive: null,
          alertes: [],
          statut: "ok",
          paiement,
        };
      }

      return {
        id: ligne.poulailler_id,
        nom: ligne.poulailler_nom,
        ouvrier: ouvrierDe(ligne),
        paiement,
        bandeActive: {
          id: ligne.bande_id,
          numero: ligne.bande_numero,
          statut: ligne.statut,
          ageJours: Number(ligne.age_jours),
          poussinsRecus: Number(ligne.poussins_recus),
          morts: Number(ligne.morts),
          vendus: Number(ligne.vendus),
          ramasses: Number(ligne.ramasses),
          vendusFerme: Number(ligne.vendus_ferme),
          restant: Number(ligne.restant),
          tauxMortalite: ligne.taux_mortalite
            ? Number(ligne.taux_mortalite)
            : 0,
          sujetsSansPrix: Number(ligne.sujets_sans_prix),
        },
        alertes: ligne.alertes,
        statut: ligne.niveau,
      };
    });

    const actives = poulaillers.filter((p) => p.bandeActive);

    res.json({
      poulaillers,
      totaux: {
        sujetsVivants: actives.reduce((t, p) => t + p.bandeActive.restant, 0),
        sujetsMorts: actives.reduce((t, p) => t + p.bandeActive.morts, 0),
        alertesActives: poulaillers.reduce((t, p) => t + p.alertes.length, 0),
        // Les deux tuiles de l'accueil : ses cycles en cours et ceux
        // qu'il a derrière lui.
        bandesEnCours: Number(compteurs.rows[0].en_cours),
        bandesCloturees: Number(compteurs.rows[0].cloturees),
      },
    });
  } catch (erreur) {
    console.error("Erreur tableau de bord :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// ---------------------------------------------------------------- détail

// Le détail reprend la même base que le tableau de bord — un seul poulailler
// cette fois — puis y ajoute ce que la carte n'affiche pas : réception,
// saisies récentes, programme de vaccination, stock.


// Le programme sanitaire complet : ce qui était prévu, ce qui a été fait,
// ce qui est en retard. La vue programme_bandes croise le programme de
// référence avec les actes réellement enregistrés.
// Le poids mesuré accompagne le pesage : « Fait » sans le chiffre
// n'apprend rien à personne, et c'est ce chiffre qui dit si la bande
// grandit normalement. Nul sur les autres actes.
const REQUETE_PROGRAMME = `
  SELECT ordre, nom, type, jour_debut, jour_fin,
         date_prevue, date_limite, confirme, date_faite, en_retard,
         poids_mesure_g, poids_min_g, poids_max_g, dans_fourchette,
         jours_faits
    FROM programme_bandes
   WHERE bande_id = $1
   ORDER BY ordre
`;

// Ce que la bande a coûté jusqu'ici. Les dépenses sont définitives dès
// qu'elles sont engagées — contrairement aux recettes, qui bougent tant que
// la vente court. Les montrer en temps réel permet au propriétaire de
// recouper chaque achat le jour même, au lieu de le découvrir au bilan.
const LIBELLE_POSTE = {
  aliment: 'Aliment',
  gaz: 'Gaz',
  litiere: 'Litière',
  vitamines: 'Vitamines',
  antistress: 'Antistress',
  anticoccidien: 'Anticoccidien',
  desinfectant: 'Désinfectants',
  vaccin: 'Médicaments & vaccins',
  autres: 'Autres produits',
  poussins: 'Poussins',
};

// Les dépenses sont un TOTAL par poste : « Aliment, 7 450 kg reçus ». Sans
// date, le propriétaire ne pouvait pas rattacher ce total à des livraisons
// réelles (retour Ndeye, oct. 2026). On lui donne le nombre de réceptions et
// la période qu'elles couvrent — le détail ligne par ligne reste à un clic,
// dans l'écran Réceptions.
//
// Le calcul se fait ici plutôt que dans la vue depenses_bandes : deux autres
// vues en dépendent, et les toucher pour trois colonnes d'affichage serait
// cher payé.
const REQUETE_DEPENSES = `
  SELECT d.poste, d.quantite, d.cout,
         j.nombre, j.premiere, j.derniere
    FROM depenses_bandes d
    LEFT JOIN LATERAL (
      SELECT count(*)              AS nombre,
             min(r.date_reception) AS premiere,
             max(r.date_reception) AS derniere
        FROM receptions_ferme r
       WHERE r.bande_id = d.bande_id AND r.poste = d.poste
    ) j ON true
   WHERE d.bande_id = $1
   ORDER BY d.cout DESC
`;

const REQUETE_STOCK = `
  SELECT produit_id, variante_id, nom, unite, quantite
    FROM stock_produits
   WHERE poulailler_id = $1 AND quantite > 0
   -- L'aliment dans l'ordre de l'élevage, pas dans l'ordre alphabétique :
   -- « Croissance, Démarrage, Finition » se lit comme une erreur de tri.
   -- Les autres catégories restent alphabétiques, faute d'ordre naturel.
   -- Les désinfectants du plus courant au plus rare, « Autre » en
   -- dernier : par ordre alphabétique, l'exception arrivait en tête.
   ORDER BY produit_id,
            CASE variante_id
              WHEN 'demarrage'      THEN 1
              WHEN 'croissance'     THEN 2
              WHEN 'finition'       THEN 3
              WHEN 'detergent'                THEN 1
              WHEN 'detergent_pm'             THEN 2
              WHEN 'detergent_sachet_liquide' THEN 3
              WHEN 'detergent_sachet_poudre'  THEN 4
              WHEN 'detergent_pesage'         THEN 5
              WHEN 'javel'                    THEN 6
              WHEN 'javel_pm'                 THEN 7
              WHEN 'javel_sachet'             THEN 8
              WHEN 'javel_grain'              THEN 9
              WHEN 'chaux_vrac'               THEN 10
              WHEN 'chaux_seau'               THEN 11
              WHEN 'virunet_pot'              THEN 12
              WHEN 'virunet_sachet'           THEN 13
              WHEN 'autre'                    THEN 14
              ELSE 15
            END,
            variante_id
`;

// Ce que SEDAP a corrigé sur la bande, avec l'ancienne et la nouvelle
// valeur. Le journal d'activité est en écriture seule (trigger
// journal_activite_intouchable) : cette trace ne peut pas être effacée.
const REQUETE_CORRECTIONS = `
  SELECT cree_le, action, details
    FROM journal_activite
   WHERE bande_id = $1
     AND action = ANY($2)
   ORDER BY cree_le DESC
   LIMIT 10
`;

// Un libellé de date lisible plutôt qu'une date brute : le propriétaire lit
// « Hier » plus vite qu'une date, et l'écran l'affiche tel quel.
function libelleJour(date) {
  const jours = Math.round(
    (new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) /
      86400000
  );

  if (jours === 0) return "Aujourd'hui";
  if (jours === 1) return "Hier";
  if (jours === 2) return "Avant-hier";
  return `Il y a ${jours} jours`;
}

async function detailPoulailler(req, res) {
  const { poulaillerId } = req.params;

  try {
    // Un identifiant non numérique ne peut désigner aucun poulailler.
    if (!/^\d+$/.test(poulaillerId)) {
      return res.status(404).json({ erreur: "Poulailler introuvable." });
    }

    const rows = await chargerFerme(req.utilisateur.id, Number(poulaillerId));

    // Aucune ligne : soit le poulailler n'existe pas, soit il n'est pas à lui.
    // On ne distingue pas les deux, pour ne rien révéler d'une autre ferme.
    if (rows.length === 0) {
      return res.status(404).json({ erreur: "Poulailler introuvable." });
    }

    // Le verrou de paiement se pose ici, pas seulement dans l'écran :
    // masquer un lien n'empêche personne d'ouvrir l'adresse directement.
    //
    // APRÈS le contrôle d'appartenance, jamais avant : répondre « 423
    // verrouillé » sur un poulailler qui n'est pas le sien reviendrait à
    // dire à n'importe qui quelles fermes sont en retard de paiement.
    const verrou = await etatPoulailler(Number(poulaillerId));
    if (verrou.etape === "verrouille") {
      return res.status(423).json({
        code: "poulailler_verrouille",
        erreur: "Le suivi de ce poulailler est suspendu jusqu'au règlement de sa facture.",
        paiement: resumerPaiement(verrou),
      });
    }

    const ligne = rows[0];

    if (!ligne.bande_id) {
      return res.json({
        id: ligne.poulailler_id,
        nom: ligne.poulailler_nom,
        ouvrier: ligne.ouvrier_prenom
          ? { nom: ligne.ouvrier_prenom, telephone: ligne.ouvrier_telephone }
          : null,
        bandeActive: null,
        saisies: [],
        programme: [],
        depenses: { lignes: [], total: 0 },
        stock: [],
        alertes: [],
        statut: "ok",
      });
    }

    const [saisies, programme, stock, depenses, corrections] = await Promise.all([
      joursDeLaBande(ligne.bande_id),
      pool.query(REQUETE_PROGRAMME, [ligne.bande_id]),
      pool.query(REQUETE_STOCK, [ligne.poulailler_id]),
      pool.query(REQUETE_DEPENSES, [ligne.bande_id]),
      // Corrections faites par SEDAP sur la bande EN COURS. Le bilan ne
      // s'ouvre qu'une fois la bande clôturée : sans cette trace ici, le
      // propriétaire verrait ses chiffres changer sans explication pendant
      // toute la durée de la bande (retour Ndeye, sept. 2026).
      pool.query(REQUETE_CORRECTIONS, [ligne.bande_id, ACTIONS_VISIBLES]),
    ]);

    // Le dernier indice de conversion de la bande en cours, pour le
    // bandeau vert — même service que la fiche admin et le bilan. La
    // ligne vient d'une vue : le service accepte bande_id comme id.
    const indice = await dernierIcDeLaBande(pool, ligne);

    res.json({
      id: ligne.poulailler_id,
      nom: ligne.poulailler_nom,
      ouvrier: ligne.ouvrier_prenom
        ? { nom: ligne.ouvrier_prenom, telephone: ligne.ouvrier_telephone }
        : null,

      bandeActive: {
        id: ligne.bande_id,
        // Le dernier indice de conversion, au même niveau que les
        // vivants et la mortalité (Mengué, 9 déc. 2026).
        ic: indice,
        numero: ligne.bande_numero,
        statut: ligne.statut,
        dateDebut: ligne.date_debut,
        ageJours: Number(ligne.age_jours),
        reception: {
          commandes:
            ligne.poussins_commandes === null
              ? null
              : Number(ligne.poussins_commandes),
          recus: Number(ligne.poussins_recus),
          mortsArrivee: Number(ligne.morts_a_larrivee),
        },
        morts: Number(ligne.morts),
        vendus: Number(ligne.vendus),
        ramasses: Number(ligne.ramasses),
        vendusFerme: Number(ligne.vendus_ferme),
        restant: Number(ligne.restant),
        tauxMortalite: ligne.taux_mortalite ? Number(ligne.taux_mortalite) : 0,
        sujetsSansPrix: Number(ligne.sujets_sans_prix),
        // Réceptions payées par le propriétaire dont le prix manque encore.
        receptionsSansPrix: Number(ligne.receptions_sans_prix),
        // Vide dans l'immense majorité des cas.
        corrections: corrections.rows.map(correctionLisible),
      },

      // Les dix dernières JOURNÉES, non saisies comprises : c'est là que
      // le propriétaire repère un oubli sans ouvrir l'historique complet.
      nombreManquants: saisies.nombreManquants,
      saisies: saisies.jours.slice(0, 10).map((j) => ({
        date: j.date,
        jour: j.jour,
        libelle: libelleJour(j.date),
        etatSaisie: j.etatSaisie,
        manques: j.manques,
        saisiLe: j.saisiLe,
        morts: j.morts,
        photos: j.photos,
        sacs: j.sacs,
        kg: j.kg,
        etat: j.etat,
        aVocal: j.aVocal,
      })),

      programme: programme.rows.map((p) => ({
        nom: p.nom,
        type: p.type,
        jourDebut: p.jour_debut,
        jourFin: p.jour_fin,
        datePrevue: p.date_prevue,
        dateLimite: p.date_limite,
        confirme: p.confirme,
        dateFaite: p.date_faite,
        enRetard: p.en_retard,
        poidsMesureG: p.poids_mesure_g === null ? null : Number(p.poids_mesure_g),
        poidsMinG: p.poids_min_g === null ? null : Number(p.poids_min_g),
        poidsMaxG: p.poids_max_g === null ? null : Number(p.poids_max_g),
        dansFourchette: p.dans_fourchette,
      })),

      depenses: {
        lignes: depenses.rows.map((d) => ({
          poste: d.poste,
          libelle: LIBELLE_POSTE[d.poste] ?? d.poste,
          quantite: Number(d.quantite),
          cout: Number(d.cout),
          // Quand ces quantités sont arrivées : une seule date si tout est
          // venu d'un coup, une période sinon.
          nombreReceptions: Number(d.nombre ?? 0),
          premiereReception: d.premiere ?? null,
          derniereReception: d.derniere ?? null,
        })),
        total: depenses.rows.reduce((t, d) => t + Number(d.cout), 0),
      },

      stock: stock.rows.map((p) => ({
        produit: p.produit_id,
        variante: p.variante_id,
        // Hors de son groupe, « Sachet 100 g » ne dit pas s'il s'agit de
        // vitamines ou d'antistress : la famille est ajoutée quand, et
        // seulement quand, le nom existe sous plusieurs d'entre elles.
        nom: nomStockAffiche(p.produit_id, p.nom),
        unite: p.unite,
        quantite: Number(p.quantite),
      })),

      alertes: ligne.alertes,
      statut: ligne.niveau,
    });
  } catch (erreur) {
    console.error("Erreur détail poulailler :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// ------------------------------------------------ historique et photos

// Vérifie que la bande appartient bien à la ferme du propriétaire connecté.
// Sans ce garde-fou, un identifiant de bande deviné donnerait accès aux
// saisies d'une autre ferme.
const REQUETE_BANDE_AUTORISEE = `
  SELECT b.id, b.poulailler_id, pl.nom AS poulailler_nom
    FROM bandes b
    JOIN poulaillers pl ON pl.id = b.poulailler_id
    JOIN fermes f ON f.id = pl.ferme_id
   WHERE b.id = $1 AND f.proprietaire_id = $2
`;

async function bandeAutorisee(bandeId, proprietaireId) {
  const { rows } = await pool.query(REQUETE_BANDE_AUTORISEE, [
    bandeId,
    proprietaireId,
  ]);
  return rows[0] ?? null;
}

// Toutes les JOURNÉES d'une bande, celles sans saisie comprises.
//
// Cette liste partait auparavant de la table des mortalités : un jour que
// personne n'avait saisi n'avait pas de ligne, donc n'apparaissait pas.
// Le propriétaire lisait J1, J3, J4 sans voir que J2 manquait. Elle part
// maintenant du calendrier de la bande (services/joursSaisie.js), partagé
// avec l'interface du responsable pour que les deux comptent pareil.
async function historiqueSaisies(req, res) {
  const { bandeId } = req.params;

  try {
    const bande = await bandeAutorisee(bandeId, req.utilisateur.id);
    if (!bande) return res.status(404).json({ erreur: "Bande introuvable." });

    const { jours, nombreManquants } = await joursDeLaBande(bandeId);

    res.json({
      bandeId: Number(bandeId),
      poulailler: bande.poulailler_nom,
      nombreManquants,
      saisies: jours.map((j) => ({
        date: j.date,
        jour: j.jour,
        libelle: libelleJour(j.date),
        etatSaisie: j.etatSaisie,
        manques: j.manques,
        saisiLe: j.saisiLe,
        morts: j.morts,
        photos: j.photos,
        sacs: j.sacs,
        kg: j.kg,
        etat: j.etat,
        aVocal: j.aVocal,
      })),
    });
  } catch (erreur) {
    console.error("Erreur historique des saisies :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// Les photos prises par l'ouvrier lors d'une saisie de mortalité. Elles sont
// déjà sur le serveur d'images : le propriétaire n'a rien à faire pour y
// accéder, on ne renvoie que leurs adresses.
const REQUETE_PHOTOS = `
  SELECT sm.date_saisie, sm.mortalite, sm.photos,
         ss.etat, ss.a_vocal, ss.vocal_url, ss.photos AS photos_sante
    FROM saisies_mortalite sm
    LEFT JOIN saisies_sante ss
      ON ss.bande_id = sm.bande_id AND ss.date_saisie = sm.date_saisie
   WHERE sm.bande_id = $1 AND sm.date_saisie = $2
`;

/**
 * Ce qu'on sait de la prise de vue des photos données (migration 025).
 *
 * Les saisies d'avant sept. 2026 n'ont pas de ligne : leurs photos
 * ressortent sans date, et l'écran l'écrit plutôt que de laisser croire
 * qu'elles ont été vérifiées.
 */
async function originesDesPhotos(urls) {
  if (!Array.isArray(urls) || urls.length === 0) return new Map();
  try {
    const { rows } = await pool.query(
      "SELECT url, prise_le, origine FROM photos_saisies WHERE url = ANY($1::text[])",
      [urls]
    );
    return new Map(rows.map((r) => [r.url, { priseLe: r.prise_le, origine: r.origine }]));
  } catch (erreur) {
    // Une photo sans date reste une photo : on l'affiche quand même.
    console.error("Lecture des dates de prise de vue impossible :", erreur.message);
    return new Map();
  }
}

/** Décore une liste d'adresses avec leur date de prise de vue. */
function avecOrigine(urls, connues) {
  return (urls ?? []).map((url, i) => ({
    numero: i + 1,
    url,
    priseLe: connues.get(url)?.priseLe ?? null,
    origine: connues.get(url)?.origine ?? "inconnue",
  }));
}

async function photosMortalite(req, res) {
  const { bandeId, date } = req.params;

  try {
    const bande = await bandeAutorisee(bandeId, req.utilisateur.id);
    if (!bande) return res.status(404).json({ erreur: "Bande introuvable." });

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
      // Le CDC prévoyait un texte, la maquette montre un vocal.
      // vocal_url est nul sur les saisies antérieures à son ajout : le
      // vocal a existé, mais n'a jamais quitté le téléphone de l'ouvrier.
      aVocal: saisie.a_vocal ?? false,
      vocalUrl: saisie.vocal_url ?? null,
      photos: avecOrigine(photos, connues),
      photosSante: avecOrigine(photosSante, connues),
    });
  } catch (erreur) {
    console.error("Erreur photos de mortalité :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// ------------------------------------------------------------ alertes

// Les alertes ne sont pas stockées : elles se déduisent de l'état courant.
// Les recalculer ici garantit qu'elles disent la même chose que le tableau
// de bord, plutôt que de dériver dans une table à tenir à jour.
async function listeAlertes(req, res) {
  try {
    const alertes = await alertesDeLaFerme(req.utilisateur.id);

    res.json({
      alertes,
      compteurs: {
        toutes: alertes.length,
        urgentes: alertes.filter((a) => a.niveau === "urgent").length,
        aSurveiller: alertes.filter((a) => a.niveau === "surveiller").length,
      },
    });
  } catch (erreur) {
    console.error("Erreur liste des alertes :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = {
  tableauDeBord,
  detailPoulailler,
  historiqueSaisies,
  photosMortalite,
  listeAlertes,
  // Réutilisées telles quelles par l'interface admin : le cahier admin
  // (section IX) dit que le détail d'une bande affiche « le même contenu
  // que le détail poulailler du propriétaire ». Les dupliquer, c'est se
  // garantir qu'un jour les deux écrans ne diront plus la même chose.
  // Photos et vocal d'une journée : l'admin les affiche aussi (il doit
  // pouvoir juger sur pièces avant de corriger une saisie), mais sans le
  // contrôle de propriété — SEDAP voit toutes les fermes.
  REQUETE_PHOTOS,
  // Dates de prise de vue : les deux interfaces les affichent sous la photo.
  originesDesPhotos,
  avecOrigine,
  libelleJour,
  REQUETE_PROGRAMME,
  REQUETE_DEPENSES,
  REQUETE_STOCK,
  LIBELLE_POSTE,
};


