const pool = require("../db/pool");

/**
 * SALAIRES & MAIN D'ŒUVRE — canevas écran 6 (Mengué, 17 déc. 2026).
 *
 * Deux questions que l'écran sépare, parce qu'elles n'ont pas la même
 * réponse :
 *
 *  · CE QUE L'OUVRIER COÛTE — son salaire, et la part que chaque bande
 *    en porte. Ce chiffre-là, la plateforme le calcule toute seule
 *    depuis le 16 déc. : inutile de demander au propriétaire de
 *    « calculer la répartition », elle est déjà faite, au prorata des
 *    jours, dans la vue `charges_bandes`.
 *
 *  · CE QUI LUI A ÉTÉ VERSÉ — les paiements, mois par mois. Nouveau :
 *    rien ne le gardait jusqu'ici.
 */

async function fermeDu(proprietaireId) {
  const { rows } = await pool.query(
    "SELECT id, nom FROM fermes WHERE proprietaire_id = $1 LIMIT 1",
    [proprietaireId]
  );
  return rows[0] ?? null;
}

const MOIS = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];

// GET /api/proprietaire/salaires
async function salairesDeLaFerme(req, res) {
  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const maintenant = new Date();
    const annee = Number(req.query.annee) || maintenant.getFullYear();
    const mois = Number(req.query.mois) || maintenant.getMonth() + 1;

    const [personnel, paiements] = await Promise.all([
      pool.query(
        `SELECT pe.id, pe.prenom, pe.role, pe.salaire, pe.prise_fonction,
                pe.poulailler_id, pl.nom AS poulailler_nom,
                -- Payé pour le mois demandé ? La question de l'écran.
                (SELECT ps.montant FROM paiements_salaire ps
                  WHERE ps.personnel_id = pe.id
                    AND ps.annee = $2 AND ps.mois = $3) AS paye_du_mois
           FROM personnel pe
           LEFT JOIN poulaillers pl ON pl.id = pe.poulailler_id
          WHERE pe.ferme_id = $1 AND pe.fin_fonction IS NULL
          ORDER BY pe.role, pe.prenom`,
        [ferme.id, annee, mois]
      ),
      pool.query(
        `SELECT ps.id, ps.montant, ps.annee, ps.mois, ps.paye_le, ps.note,
                pe.prenom, pe.role
           FROM paiements_salaire ps
           JOIN personnel pe ON pe.id = ps.personnel_id
          WHERE ps.ferme_id = $1
          ORDER BY ps.annee DESC, ps.mois DESC, pe.prenom
          LIMIT 60`,
        [ferme.id]
      ),
    ]);

    const ouvriers = personnel.rows.map((p) => ({
      id: p.id,
      prenom: p.prenom,
      role: p.role,
      salaire: Number(p.salaire ?? 0),
      priseFonction: p.prise_fonction,
      poulaillerId: p.poulailler_id,
      poulailler: p.poulailler_nom,
      payeDuMois: p.paye_du_mois === null ? null : Number(p.paye_du_mois),
    }));

    res.json({
      ferme: { id: ferme.id, nom: ferme.nom },
      annee,
      mois,
      libelleMois: `${MOIS[mois - 1]} ${annee}`,
      ouvriers,
      masseSalariale: ouvriers.reduce((t, o) => t + o.salaire, 0),
      paiements: paiements.rows.map((p) => ({
        id: p.id,
        prenom: p.prenom,
        role: p.role,
        montant: Number(p.montant),
        annee: p.annee,
        mois: p.mois,
        libelleMois: `${MOIS[p.mois - 1]} ${p.annee}`,
        payeLe: p.paye_le,
        note: p.note,
      })),
    });
  } catch (erreur) {
    console.error("Erreur salaires de la ferme :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// GET /api/proprietaire/salaires/:personnelId
async function unOuvrier(req, res) {
  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const { rows } = await pool.query(
      `SELECT pe.id, pe.prenom, pe.role, pe.salaire, pe.telephone,
              pe.prise_fonction, pe.poulailler_id, pl.nom AS poulailler_nom
         FROM personnel pe
         LEFT JOIN poulaillers pl ON pl.id = pe.poulailler_id
        WHERE pe.id = $1 AND pe.ferme_id = $2`,
      [req.params.personnelId, ferme.id]
    );

    const p = rows[0];
    if (!p) return res.status(404).json({ erreur: "Ouvrier introuvable." });

    const [imputations, paiements] = await Promise.all([
      // L'imputation RÉELLE, telle qu'elle pèse déjà sur les bilans.
      // Le canevas proposait un bouton « Calculer la répartition » : il
      // n'a plus d'objet, le calcul est fait et c'est son résultat qu'on
      // montre, avec les jours qui l'expliquent.
      pool.query(
        `SELECT c.bande_id, c.montant, b.numero, b.date_debut, b.date_fin,
                pl.nom AS poulailler_nom,
                (LEAST(COALESCE(b.date_fin, now())::date, current_date)
                   - GREATEST(b.date_debut::date, $2::date) + 1) AS jours
           FROM charges_bandes c
           JOIN bandes b ON b.id = c.bande_id
           JOIN poulaillers pl ON pl.id = b.poulailler_id
          WHERE c.origine = 'salaire' AND c.source_id = $1
          ORDER BY b.date_debut DESC
          LIMIT 12`,
        [p.id, p.prise_fonction]
      ),
      pool.query(
        `SELECT id, montant, annee, mois, paye_le, note
           FROM paiements_salaire WHERE personnel_id = $1
          ORDER BY annee DESC, mois DESC LIMIT 24`,
        [p.id]
      ),
    ]);

    res.json({
      id: p.id,
      prenom: p.prenom,
      role: p.role,
      telephone: p.telephone,
      salaire: Number(p.salaire ?? 0),
      priseFonction: p.prise_fonction,
      poulailler: p.poulailler_nom,
      // Un ouvrier sans poulailler sert toute la ferme : son salaire se
      // partage entre les poulaillers. Le dire évite la question « pourquoi
      // seulement 15 000 sur cette bande ? ».
      surTouteLaFerme: p.poulailler_id === null,
      imputations: imputations.rows.map((i) => ({
        bandeId: i.bande_id,
        numero: i.numero,
        poulailler: i.poulailler_nom,
        montant: Number(i.montant),
        jours: Number(i.jours),
        dateDebut: i.date_debut,
        dateFin: i.date_fin,
      })),
      paiements: paiements.rows.map((x) => ({
        id: x.id,
        montant: Number(x.montant),
        annee: x.annee,
        mois: x.mois,
        libelleMois: `${MOIS[x.mois - 1]} ${x.annee}`,
        payeLe: x.paye_le,
        note: x.note,
      })),
    });
  } catch (erreur) {
    console.error("Erreur détail d'un ouvrier :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/proprietaire/salaires/:personnelId/paiements
async function enregistrerPaiement(req, res) {
  const montant = Number(req.body?.montant);
  const annee = Number(req.body?.annee);
  const mois = Number(req.body?.mois);
  const note = String(req.body?.note ?? "").trim() || null;

  if (!Number.isFinite(montant) || montant <= 0) {
    return res.status(400).json({ erreur: "Indiquez le montant versé." });
  }
  if (!Number.isInteger(mois) || mois < 1 || mois > 12) {
    return res.status(400).json({ erreur: "Mois invalide." });
  }
  if (!Number.isInteger(annee) || annee < 2020 || annee > 2100) {
    return res.status(400).json({ erreur: "Année invalide." });
  }

  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const { rows: personne } = await pool.query(
      "SELECT id FROM personnel WHERE id = $1 AND ferme_id = $2",
      [req.params.personnelId, ferme.id]
    );
    if (!personne[0]) {
      return res.status(404).json({ erreur: "Ouvrier introuvable." });
    }

    // Repasser sur le même mois corrige le montant au lieu d'empiler
    // une seconde ligne : c'est presque toujours une correction.
    const { rows } = await pool.query(
      `INSERT INTO paiements_salaire (personnel_id, ferme_id, montant, annee, mois, note)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (personnel_id, annee, mois)
       DO UPDATE SET montant = EXCLUDED.montant,
                     note = EXCLUDED.note,
                     paye_le = CURRENT_DATE
       RETURNING id, montant, annee, mois, paye_le, note`,
      [personne[0].id, ferme.id, montant, annee, mois, note]
    );

    res.status(201).json({
      id: rows[0].id,
      montant: Number(rows[0].montant),
      annee: rows[0].annee,
      mois: rows[0].mois,
      libelleMois: `${MOIS[rows[0].mois - 1]} ${rows[0].annee}`,
      payeLe: rows[0].paye_le,
      note: rows[0].note,
    });
  } catch (erreur) {
    console.error("Erreur enregistrement d'un paiement :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// DELETE /api/proprietaire/salaires/paiements/:paiementId
async function supprimerPaiement(req, res) {
  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const { rowCount } = await pool.query(
      "DELETE FROM paiements_salaire WHERE id = $1 AND ferme_id = $2",
      [req.params.paiementId, ferme.id]
    );
    if (rowCount === 0) {
      return res.status(404).json({ erreur: "Paiement introuvable." });
    }

    res.json({ supprime: Number(req.params.paiementId) });
  } catch (erreur) {
    console.error("Erreur suppression d'un paiement :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = {
  salairesDeLaFerme,
  unOuvrier,
  enregistrerPaiement,
  supprimerPaiement,
};
