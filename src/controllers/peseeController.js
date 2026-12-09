const pool = require("../db/pool");
const { echantillonAttendu, enregistrerPesee } = require("../services/pesee");

/**
 * La pesée par échantillon — décision Mengué, 9 déc. 2026.
 *
 * Le responsable ne saisit plus une moyenne qu'il a calculée : il pèse
 * les sujets un par un sur son téléphone, et la plateforme fait le
 * reste. Le nombre de sujets à peser dépend de la taille de la bande
 * (40 au minimum en dessous de 2 000, 60 jusqu'à 5 000, 100 au-delà).
 */

// 10 000 g : aucun poulet de chair n'y arrive. C'est forcément une
// virgule oubliée ou un zéro de trop.
const POIDS_MAX_G = 10000;

/**
 * L'effectif vivant du jour — c'est lui qui décide combien de sujets
 * peser. Même calcul que « sujets restants » de l'accueil.
 *
 * L'appartenance de la bande au poulailler du responsable est déjà
 * vérifiée en amont par `verifierProprietaireBande`.
 */
async function effectifVivant(bandeId) {
  const { rows } = await pool.query(
    `SELECT b.poussins_recus - b.morts_a_larrivee
              - coalesce((SELECT sum(sm.mortalite) FROM saisies_mortalite sm
                           WHERE sm.bande_id = b.id), 0)
              - coalesce((SELECT sum(v.quantite) FROM ventes v
                           WHERE v.bande_id = b.id), 0) AS effectif
       FROM bandes b
      WHERE b.id = $1`,
    [bandeId]
  );
  return rows[0] ? Number(rows[0].effectif) : null;
}

// POST /api/bandes/:bandeId/pesees/:jour  { poids: [1450, 1502, …], dateSaisie }
async function enregistrerUnePesee(req, res) {
  const bandeId = Number(req.params.bandeId);
  const jour = Number(req.params.jour);
  const { poids, dateSaisie } = req.body ?? {};

  if (!Number.isInteger(jour) || jour < 1 || jour > 120) {
    return res.status(400).json({ erreur: "Jour invalide." });
  }
  if (!Array.isArray(poids) || poids.length === 0) {
    return res.status(400).json({ erreur: "Aucun poids reçu." });
  }

  const valeurs = poids.map(Number);
  if (valeurs.some((p) => !Number.isFinite(p) || p <= 0 || p > POIDS_MAX_G)) {
    return res.status(400).json({ erreur: "Un des poids est invalide." });
  }

  try {
    const effectif = await effectifVivant(bandeId);
    if (effectif === null) return res.status(404).json({ erreur: "Bande introuvable." });

    const { minimum } = await echantillonAttendu(effectif);
    if (valeurs.length < minimum) {
      return res.status(400).json({
        erreur: `Il faut peser au moins ${minimum} sujets. Vous en avez ${valeurs.length}.`,
        minimum,
      });
    }

    const resultat = await enregistrerPesee(bandeId, jour, valeurs, dateSaisie);
    res.status(resultat.deja ? 200 : 201).json(resultat);
  } catch (erreur) {
    console.error("Erreur enregistrement de la pesée :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = { enregistrerUnePesee, effectifVivant };
