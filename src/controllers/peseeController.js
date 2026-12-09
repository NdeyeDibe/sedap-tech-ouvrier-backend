const pool = require("../db/pool");
const {
  etatPesee,
  ajouterPoids,
  retirerPoids,
  validerPesee,
} = require("../services/pesee");

/**
 * La pesée par échantillon — décision Mengué, 9 déc. 2026.
 *
 * Le responsable ne saisit plus une moyenne qu'il a calculée : il saisit
 * chaque poids, un par un, et la plateforme fait le reste. Le nombre de
 * sujets à peser dépend de la taille de la bande (40 au minimum en
 * dessous de 2 000, 60 jusqu'à 5 000, 100 au-delà).
 *
 * Chaque poids part dès qu'il est saisi : une pesée de cent sujets dure,
 * le réseau tombe, et personne ne doit tout recommencer pour autant. La
 * moyenne n'est calculée qu'à la validation.
 */

/**
 * La bande et son effectif vivant du jour — c'est lui qui décide combien
 * de sujets peser.
 *
 * L'appartenance au poulailler du responsable est déjà vérifiée en amont
 * par le middleware `verifierProprietaireBande`, monté sur toutes les
 * routes de ce fichier.
 *
 * Même calcul que « sujets restants » de l'accueil : les poussins reçus,
 * moins les morts à l'arrivée, moins la mortalité déclarée, moins les
 * sujets vendus.
 */
async function bandeAvecEffectif(bandeId) {
  const { rows } = await pool.query(
    `SELECT b.id,
            b.poussins_recus - b.morts_a_larrivee
              - coalesce((SELECT sum(sm.mortalite) FROM saisies_mortalite sm
                           WHERE sm.bande_id = b.id), 0)
              - coalesce((SELECT sum(v.quantite) FROM ventes v
                           WHERE v.bande_id = b.id), 0) AS effectif_vivant
       FROM bandes b
      WHERE b.id = $1`,
    [bandeId]
  );
  return rows[0] ?? null;
}

function jourValide(valeur) {
  const jour = Number(valeur);
  return Number.isInteger(jour) && jour >= 1 && jour <= 120 ? jour : null;
}

// GET /api/bandes/:bandeId/pesees/:jour
async function lirePesee(req, res) {
  const jour = jourValide(req.params.jour);
  if (!jour) return res.status(400).json({ erreur: "Jour invalide." });

  try {
    const bande = await bandeAvecEffectif(Number(req.params.bandeId));
    if (!bande) return res.status(404).json({ erreur: "Bande introuvable." });

    res.json(await etatPesee(bande.id, jour, Number(bande.effectif_vivant)));
  } catch (erreur) {
    console.error("Erreur lecture pesée :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/bandes/:bandeId/pesees/:jour/poids  { poidsG }
async function ajouterUnPoids(req, res) {
  const jour = jourValide(req.params.jour);
  const poidsG = Number(req.body?.poidsG);

  if (!jour) return res.status(400).json({ erreur: "Jour invalide." });
  // 10 000 g : aucun poulet de chair n'y arrive, c'est forcément une
  // virgule oubliée ou un zéro de trop.
  if (!Number.isFinite(poidsG) || poidsG <= 0 || poidsG > 10000) {
    return res.status(400).json({ erreur: "Poids invalide." });
  }

  try {
    const bande = await bandeAvecEffectif(Number(req.params.bandeId));
    if (!bande) return res.status(404).json({ erreur: "Bande introuvable." });

    const etat = await etatPesee(bande.id, jour, Number(bande.effectif_vivant));
    if (etat.validee) {
      return res.status(409).json({
        erreur: "Cette pesée est déjà validée. Demandez la correction à SEDAP.",
      });
    }

    await ajouterPoids(bande.id, jour, poidsG);
    res.status(201).json(await etatPesee(bande.id, jour, Number(bande.effectif_vivant)));
  } catch (erreur) {
    console.error("Erreur ajout d'un poids :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// DELETE /api/bandes/:bandeId/pesees/:jour/poids/:rang
async function supprimerUnPoids(req, res) {
  const jour = jourValide(req.params.jour);
  const rang = Number(req.params.rang);
  if (!jour || !Number.isInteger(rang)) {
    return res.status(400).json({ erreur: "Requête invalide." });
  }

  try {
    const bande = await bandeAvecEffectif(Number(req.params.bandeId));
    if (!bande) return res.status(404).json({ erreur: "Bande introuvable." });

    const etat = await etatPesee(bande.id, jour, Number(bande.effectif_vivant));
    if (etat.validee) {
      return res.status(409).json({
        erreur: "Cette pesée est déjà validée. Demandez la correction à SEDAP.",
      });
    }

    const retire = await retirerPoids(bande.id, jour, rang);
    if (!retire) return res.status(404).json({ erreur: "Ce poids n'existe plus." });

    res.json(await etatPesee(bande.id, jour, Number(bande.effectif_vivant)));
  } catch (erreur) {
    console.error("Erreur suppression d'un poids :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/bandes/:bandeId/pesees/:jour/valider
async function validerUnePesee(req, res) {
  const jour = jourValide(req.params.jour);
  if (!jour) return res.status(400).json({ erreur: "Jour invalide." });

  try {
    const bande = await bandeAvecEffectif(Number(req.params.bandeId));
    if (!bande) return res.status(404).json({ erreur: "Bande introuvable." });

    const resultat = await validerPesee(bande.id, jour, Number(bande.effectif_vivant));

    if (!resultat.ok && resultat.raison === "deja_validee") {
      return res.status(409).json({ erreur: "Cette pesée est déjà validée." });
    }
    if (!resultat.ok && resultat.raison === "pas_assez") {
      return res.status(400).json({
        erreur: `Il faut peser au moins ${resultat.etat.minimum} sujets. Vous en avez ${resultat.etat.poids.length}.`,
        etat: resultat.etat,
      });
    }

    res.status(201).json(resultat);
  } catch (erreur) {
    console.error("Erreur validation de la pesée :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = { lirePesee, ajouterUnPoids, supprimerUnPoids, validerUnePesee };
