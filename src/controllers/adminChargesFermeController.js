const pool = require("../db/pool");
const { parAdmin } = require("../services/journal");
const {
  DUREE_PAR_DEFAUT,
  enveloppeInvestissement,
  enveloppeLocation,
  lireInvestissement,
  lireLocation,
} = require("./proprietaireChargesFermeController");

/**
 * LES CHARGES D'UNE FERME, CÔTÉ SEDAP.
 *
 * « L'admin aussi doit avoir l'amortissement pour pouvoir corriger »
 * (Mengué, 16 déc. 2026). Le propriétaire saisit lui-même son bâtiment,
 * son matériel et son loyer, mais il se trompe, ou il ne le fait pas du
 * tout — et c'est SEDAP qu'on appelle. Sans ce chemin, le bilan restait
 * faux et personne ne pouvait le réparer.
 *
 * Mêmes règles, mêmes contrôles, même vue de calcul que côté
 * propriétaire : les deux écrans écrivent dans les mêmes tables, et
 * `charges_bandes` reste le seul endroit où le partage est décidé.
 *
 * Une différence : tout passe au JOURNAL. Le propriétaire doit pouvoir
 * voir que SEDAP a touché à ses chiffres, et lesquels.
 */

async function fermeOuRien(fermeId) {
  const { rows } = await pool.query(
    `SELECT f.id, f.nom, r.bandes_par_an
       FROM fermes f
       JOIN rythme_fermes r ON r.ferme_id = f.id
      WHERE f.id = $1`,
    [fermeId]
  );
  return rows[0] ?? null;
}

/** Une ligne, à condition qu'elle appartienne bien à cette ferme. */
async function ligneDeLaFerme(table, id, fermeId) {
  const { rows } = await pool.query(
    `SELECT * FROM ${table} WHERE id = $1 AND ferme_id = $2`,
    [id, fermeId]
  );
  return rows[0] ?? null;
}

const motifDe = (corps) => String(corps?.motif ?? "").trim();

// GET /api/admin/fermes/:fermeId/charges
async function chargesDeLaFermeAdmin(req, res) {
  try {
    const ferme = await fermeOuRien(req.params.fermeId);
    if (!ferme) return res.status(404).json({ erreur: "Ferme introuvable." });

    const bandesParAn = Number(ferme.bandes_par_an);

    const [investissements, locations, poulaillers, salaires] = await Promise.all([
      pool.query(
        `SELECT i.*,
                (SELECT count(*) FROM bandes b
                   JOIN poulaillers pl ON pl.id = b.poulailler_id
                  WHERE pl.ferme_id = i.ferme_id
                    AND b.date_debut::date >= i.date_achat) AS bandes_depuis_achat
           FROM investissements i
          WHERE i.ferme_id = $1
          ORDER BY i.type, i.date_achat DESC`,
        [ferme.id]
      ),
      pool.query("SELECT * FROM locations WHERE ferme_id = $1 ORDER BY debut DESC", [ferme.id]),
      pool.query(
        "SELECT id, nom, bandes_par_an FROM poulaillers WHERE ferme_id = $1 ORDER BY nom",
        [ferme.id]
      ),
      // Les salaires ne se saisissent pas ici — ils vivent dans le
      // personnel — mais ils pèsent sur les mêmes bandes : les cacher à
      // SEDAP rendrait le total du bilan inexplicable.
      pool.query(
        `SELECT pe.id, pe.prenom, pe.role, pe.salaire, pe.poulailler_id,
                pl.nom AS poulailler_nom
           FROM personnel pe
           LEFT JOIN poulaillers pl ON pl.id = pe.poulailler_id
          WHERE pe.ferme_id = $1 AND pe.fin_fonction IS NULL
            AND pe.salaire IS NOT NULL AND pe.salaire > 0
          ORDER BY pe.role, pe.prenom`,
        [ferme.id]
      ),
    ]);

    res.json({
      ferme: { id: ferme.id, nom: ferme.nom },
      bandesParAn,
      poulaillers: poulaillers.rows.map((p) => ({
        id: p.id,
        nom: p.nom,
        bandesParAn: Number(p.bandes_par_an),
      })),
      dureeParDefaut: DUREE_PAR_DEFAUT,
      investissements: investissements.rows.map((i) =>
        enveloppeInvestissement(i, bandesParAn, Number(i.bandes_depuis_achat))
      ),
      locations: locations.rows.map(enveloppeLocation),
      salaires: salaires.rows.map((s) => ({
        id: s.id,
        prenom: s.prenom,
        role: s.role,
        salaire: Number(s.salaire),
        poulaillerNom: s.poulailler_nom,
      })),
    });
  } catch (erreur) {
    console.error("Erreur charges de la ferme (admin) :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/admin/fermes/:fermeId/investissements
async function ajouterInvestissementAdmin(req, res) {
  const { erreur, valeurs } = lireInvestissement(req.body ?? {});
  if (erreur) return res.status(400).json({ erreur });

  try {
    const ferme = await fermeOuRien(req.params.fermeId);
    if (!ferme) return res.status(404).json({ erreur: "Ferme introuvable." });

    const { rows } = await pool.query(
      `INSERT INTO investissements (ferme_id, type, nom, cout, date_achat, duree_annees)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [ferme.id, valeurs.type, valeurs.nom, valeurs.cout, valeurs.dateAchat, valeurs.dureeAnnees]
    );

    parAdmin(req, {
      action: "charge_ferme_ajoutee",
      cibleType: "ferme",
      cibleId: ferme.id,
      details: {
        motif: motifDe(req.body),
        champs: {
          nature: { libelle: "Nature", avant: "—", apres: valeurs.type },
          nom: { libelle: "Nom", avant: "—", apres: valeurs.nom },
          cout: { libelle: "Coût", avant: "—", apres: valeurs.cout },
        },
      },
    });

    res.status(201).json(enveloppeInvestissement(rows[0], Number(ferme.bandes_par_an), 0));
  } catch (err) {
    console.error("Erreur ajout d'un investissement (admin) :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// PATCH /api/admin/fermes/:fermeId/investissements/:id
async function modifierInvestissementAdmin(req, res) {
  const { erreur, valeurs } = lireInvestissement(req.body ?? {});
  if (erreur) return res.status(400).json({ erreur });

  try {
    const ferme = await fermeOuRien(req.params.fermeId);
    if (!ferme) return res.status(404).json({ erreur: "Ferme introuvable." });

    const existant = await ligneDeLaFerme("investissements", req.params.id, ferme.id);
    if (!existant) return res.status(404).json({ erreur: "Investissement introuvable." });

    const { rows } = await pool.query(
      `UPDATE investissements
          SET type = $2, nom = $3, cout = $4, date_achat = $5, duree_annees = $6
        WHERE id = $1 RETURNING *`,
      [existant.id, valeurs.type, valeurs.nom, valeurs.cout, valeurs.dateAchat, valeurs.dureeAnnees]
    );

    parAdmin(req, {
      action: "charge_ferme_corrigee",
      cibleType: "ferme",
      cibleId: ferme.id,
      details: {
        motif: motifDe(req.body),
        champs: {
          nom: { libelle: "Nom", avant: existant.nom, apres: valeurs.nom },
          cout: { libelle: "Coût", avant: Number(existant.cout), apres: valeurs.cout },
        },
      },
    });

    res.json(enveloppeInvestissement(rows[0], Number(ferme.bandes_par_an), 0));
  } catch (err) {
    console.error("Erreur modification d'un investissement (admin) :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// DELETE /api/admin/fermes/:fermeId/investissements/:id
async function supprimerInvestissementAdmin(req, res) {
  try {
    const existant = await ligneDeLaFerme(
      "investissements",
      req.params.id,
      req.params.fermeId
    );
    if (!existant) return res.status(404).json({ erreur: "Investissement introuvable." });

    await pool.query("DELETE FROM investissements WHERE id = $1", [existant.id]);

    parAdmin(req, {
      action: "charge_ferme_supprimee",
      cibleType: "ferme",
      cibleId: Number(req.params.fermeId),
      details: {
        motif: motifDe(req.body),
        champs: { nom: { libelle: "Supprimé", avant: existant.nom, apres: "—" } },
      },
    });

    res.json({ supprime: existant.id });
  } catch (err) {
    console.error("Erreur suppression d'un investissement (admin) :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/admin/fermes/:fermeId/locations
async function ajouterLocationAdmin(req, res) {
  const { erreur, valeurs } = lireLocation(req.body ?? {});
  if (erreur) return res.status(400).json({ erreur });

  try {
    const ferme = await fermeOuRien(req.params.fermeId);
    if (!ferme) return res.status(404).json({ erreur: "Ferme introuvable." });

    const { rows } = await pool.query(
      `INSERT INTO locations (ferme_id, nom, montant, mode, debut, fin)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [ferme.id, valeurs.nom, valeurs.montant, valeurs.mode, valeurs.debut, valeurs.fin]
    );

    parAdmin(req, {
      action: "charge_ferme_ajoutee",
      cibleType: "ferme",
      cibleId: ferme.id,
      details: {
        motif: motifDe(req.body),
        champs: {
          nature: { libelle: "Nature", avant: "—", apres: "location" },
          nom: { libelle: "Nom", avant: "—", apres: valeurs.nom },
          montant: { libelle: "Montant", avant: "—", apres: valeurs.montant },
        },
      },
    });

    res.status(201).json(enveloppeLocation(rows[0]));
  } catch (err) {
    console.error("Erreur ajout d'une location (admin) :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// PATCH /api/admin/fermes/:fermeId/locations/:id
async function modifierLocationAdmin(req, res) {
  const { erreur, valeurs } = lireLocation(req.body ?? {});
  if (erreur) return res.status(400).json({ erreur });

  try {
    const existante = await ligneDeLaFerme("locations", req.params.id, req.params.fermeId);
    if (!existante) return res.status(404).json({ erreur: "Location introuvable." });

    const { rows } = await pool.query(
      `UPDATE locations SET nom = $2, montant = $3, mode = $4, debut = $5, fin = $6
        WHERE id = $1 RETURNING *`,
      [existante.id, valeurs.nom, valeurs.montant, valeurs.mode, valeurs.debut, valeurs.fin]
    );

    parAdmin(req, {
      action: "charge_ferme_corrigee",
      cibleType: "ferme",
      cibleId: Number(req.params.fermeId),
      details: {
        motif: motifDe(req.body),
        champs: {
          nom: { libelle: "Nom", avant: existante.nom, apres: valeurs.nom },
          montant: {
            libelle: "Montant",
            avant: Number(existante.montant),
            apres: valeurs.montant,
          },
        },
      },
    });

    res.json(enveloppeLocation(rows[0]));
  } catch (err) {
    console.error("Erreur modification d'une location (admin) :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// DELETE /api/admin/fermes/:fermeId/locations/:id
async function supprimerLocationAdmin(req, res) {
  try {
    const existante = await ligneDeLaFerme("locations", req.params.id, req.params.fermeId);
    if (!existante) return res.status(404).json({ erreur: "Location introuvable." });

    await pool.query("DELETE FROM locations WHERE id = $1", [existante.id]);

    parAdmin(req, {
      action: "charge_ferme_supprimee",
      cibleType: "ferme",
      cibleId: Number(req.params.fermeId),
      details: {
        motif: motifDe(req.body),
        champs: { nom: { libelle: "Supprimé", avant: existante.nom, apres: "—" } },
      },
    });

    res.json({ supprime: existante.id });
  } catch (err) {
    console.error("Erreur suppression d'une location (admin) :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// PATCH /api/admin/fermes/:fermeId/poulaillers/:poulaillerId/bandes-par-an
async function reglerBandesParAnAdmin(req, res) {
  const bandesParAn = Number(req.body?.bandesParAn);
  if (!Number.isInteger(bandesParAn) || bandesParAn < 1 || bandesParAn > 12) {
    return res.status(400).json({ erreur: "Indiquez entre 1 et 12 bandes par an." });
  }

  try {
    const { rowCount } = await pool.query(
      `UPDATE poulaillers SET bandes_par_an = $3
        WHERE id = $1 AND ferme_id = $2`,
      [req.params.poulaillerId, req.params.fermeId, bandesParAn]
    );
    if (rowCount === 0) return res.status(404).json({ erreur: "Poulailler introuvable." });

    res.json({ bandesParAn });
  } catch (err) {
    console.error("Erreur réglage des bandes par an (admin) :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = {
  chargesDeLaFermeAdmin,
  ajouterInvestissementAdmin,
  modifierInvestissementAdmin,
  supprimerInvestissementAdmin,
  ajouterLocationAdmin,
  modifierLocationAdmin,
  supprimerLocationAdmin,
  reglerBandesParAnAdmin,
};
