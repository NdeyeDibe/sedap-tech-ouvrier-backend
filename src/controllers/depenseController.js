const pool = require("../db/pool");

/**
 * LES AUTRES DÉPENSES, SAISIES PAR LE RESPONSABLE.
 *
 * Déplumage, conditionnement, glace, transport : des dépenses que le
 * responsable engage sur place, le jour de la vente, et que personne
 * n'enregistrait (Mengué, 29 déc. 2026). Elles finissaient au mieux
 * dans un carnet, au pire nulle part — et le bénéfice de la bande les
 * ignorait.
 *
 * Elles vont dans la table `frais`, celle du propriétaire, avec un
 * rattachement à la bande. Un seul endroit pour les dépenses, sinon il
 * faudrait additionner deux tables partout et l'une finirait oubliée.
 *
 * CE QUE LE RESPONSABLE NE FAIT PAS : l'eau, l'électricité, le
 * gardiennage. Ces charges-là concernent toute la ferme et pas une
 * bande — le compteur ne sait pas quel poulailler a consommé. Elles
 * restent au propriétaire.
 */

// Les catégories que le responsable peut saisir. La liste est fermée :
// sans elle, « transport » finirait écrit de cinq façons et aucun total
// ne serait possible.
const CATEGORIES = {
  deplumage: "Déplumage",
  conditionnement: "Conditionnement et emballage",
  glace: "Glace",
  transport: "Transport et livraison",
  // « Prestation » (mot choisi par Ndeye, 29 déc. 2026) : les bras
  // qu'on appelle pour une journée — attraper et charger les poulets au
  // ramassage, nettoyer le bâtiment entre deux bandes. Rien à voir avec
  // le personnel déclaré, payé au mois dans Finance.
  prestation: "Prestation",
  autre: "Autre dépense",
};

// POST /api/bandes/:bandeId/depenses
async function ajouterDepense(req, res) {
  const { bandeId } = req.params;
  const categorie = String(req.body?.categorie ?? "").trim();
  const montant = Number(req.body?.montant);
  const description = String(req.body?.description ?? "").trim();

  if (!CATEGORIES[categorie]) {
    return res.status(400).json({ erreur: "Choisissez le type de dépense." });
  }
  if (!Number.isFinite(montant) || montant <= 0) {
    return res.status(400).json({ erreur: "Indiquez le montant payé." });
  }
  // Un plafond franc plutôt qu'un chiffre absurde accepté en silence :
  // un doigt qui glisse sur le pavé numérique ne doit pas écraser le
  // bilan d'une bande.
  if (montant > 10000000) {
    return res.status(400).json({ erreur: "Montant trop élevé : vérifiez la saisie." });
  }
  if (categorie === "autre" && description === "") {
    return res.status(400).json({ erreur: "Dites de quelle dépense il s'agit." });
  }

  try {
    const { rows: contexte } = await pool.query(
      `SELECT b.id, pl.id AS poulailler_id, pl.ferme_id
         FROM bandes b
         JOIN poulaillers pl ON pl.id = b.poulailler_id
        WHERE b.id = $1`,
      [bandeId]
    );
    if (contexte.length === 0) {
      return res.status(404).json({ erreur: "Bande introuvable." });
    }

    const { rows } = await pool.query(
      `INSERT INTO frais
         (ferme_id, poulailler_id, bande_id, description, montant,
          date_depense, categorie, saisi_par_ouvrier_id)
       VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, $6, $7)
       RETURNING id, description, montant, date_depense, categorie, cree_le,
                 true AS par_le_responsable`,
      [
        contexte[0].ferme_id,
        contexte[0].poulailler_id,
        contexte[0].id,
        description || CATEGORIES[categorie],
        Math.round(montant),
        categorie,
        // Le jeton du responsable pose `ouvrierId`, pas `utilisateur`.
        req.ouvrierId,
      ]
    );

    res.status(201).json(enveloppe(rows[0]));
  } catch (erreur) {
    console.error("Erreur ajout d'une dépense :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// GET /api/bandes/:bandeId/depenses
async function listerDepenses(req, res) {
  try {
    const { rows } = await pool.query(
      `SELECT id, description, montant, date_depense, categorie, cree_le,
              saisi_par_ouvrier_id IS NOT NULL AS par_le_responsable
         FROM frais
        WHERE bande_id = $1
        ORDER BY cree_le DESC`,
      [req.params.bandeId]
    );

    res.json({
      categories: Object.entries(CATEGORIES).map(([cle, libelle]) => ({ cle, libelle })),
      depenses: rows.map(enveloppe),
      total: rows.reduce((t, d) => t + Number(d.montant), 0),
    });
  } catch (erreur) {
    console.error("Erreur liste des dépenses :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

function enveloppe(ligne) {
  return {
    id: ligne.id,
    categorie: ligne.categorie,
    libelle: CATEGORIES[ligne.categorie] ?? "Autre dépense",
    description: ligne.description,
    montant: Number(ligne.montant),
    date: ligne.date_depense,
    // L'heure exacte de la saisie, pas seulement le jour : quand deux
    // personnes saisissent la même dépense à dix minutes d'écart, c'est
    // la minute qui permet de dire laquelle est le doublon (Ndeye,
    // 29 déc. 2026).
    creeLe: ligne.cree_le,
    parLeResponsable: ligne.par_le_responsable ?? true,
  };
}

module.exports = { ajouterDepense, listerDepenses, CATEGORIES };
