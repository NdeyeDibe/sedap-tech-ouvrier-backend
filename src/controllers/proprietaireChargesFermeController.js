const pool = require("../db/pool");

/**
 * LES CHARGES DE LA FERME — bâtiment, matériel, loyer.
 *
 * Demande de Mengué et des éleveurs professionnels, 16 déc. 2026 : le
 * bénéfice d'une bande ignorait ce qui se paie en dehors du stock, et le
 * propriétaire décidait de relancer une bande sur un chiffre trop beau.
 *
 * TOUT EST ATTACHÉ À LA FERME. Une ferme, c'est un bâtiment ; dedans il
 * y a un ou plusieurs poulaillers. Demander à quel poulailler appartient
 * le loyer n'aurait pas de sens (Ndeye, 16 déc. 2026).
 *
 * Trois règles, et elles ne se comptent pas pareil :
 *   — MATÉRIEL : amorti sur 2 ans, en parts égales sur les bandes de la
 *     ferme. Six bandes par an et par poulailler par défaut, donc 36
 *     bandes pour une ferme de trois poulaillers sur deux ans.
 *   — BÂTIMENT : amorti sur 10 ans, au mois, au prorata des jours de la
 *     bande — il sert aussi pendant le vide sanitaire.
 *   — LOYER : même prorata s'il est mensuel, ou un forfait par bande.
 *
 * Le calcul vit dans la vue `charges_bandes` : un seul endroit, et le
 * bilan de chaque bande le déduit tout seul.
 */

const TYPES = ["materiel", "batiment"];
const MODES = ["mensuel", "par_bande"];
// Ce que la plateforme propose, et que l'éleveur peut corriger.
const DUREE_PAR_DEFAUT = { materiel: 2, batiment: 10 };

async function fermeDu(proprietaireId) {
  const { rows } = await pool.query(
    `SELECT f.id, f.nom, r.bandes_par_an
       FROM fermes f
       JOIN rythme_fermes r ON r.ferme_id = f.id
      WHERE f.proprietaire_id = $1`,
    [proprietaireId]
  );
  return rows[0] ?? null;
}

/** Une ligne de la ferme du demandeur, ou rien. */
async function ligneDeLaFerme(table, id, proprietaireId) {
  const { rows } = await pool.query(
    `SELECT t.* FROM ${table} t
       JOIN fermes f ON f.id = t.ferme_id
      WHERE t.id = $1 AND f.proprietaire_id = $2`,
    [id, proprietaireId]
  );
  return rows[0] ?? null;
}

const jourSeul = (valeur) =>
  valeur instanceof Date ? valeur.toISOString().slice(0, 10) : String(valeur).slice(0, 10);

/**
 * Ce que l'écran affiche d'un investissement : sa part, et où il en est.
 * Un éleveur veut savoir ce qu'il lui reste à amortir, pas seulement ce
 * qu'il a payé.
 */
function enveloppeInvestissement(ligne, bandesParAn, bandesDepuisAchat) {
  const cout = Number(ligne.cout);
  const duree = Number(ligne.duree_annees);
  const estMateriel = ligne.type === "materiel";

  const bandesTotal = estMateriel ? duree * bandesParAn : null;
  const portees = estMateriel ? Math.min(bandesDepuisAchat ?? 0, bandesTotal) : null;

  const finLe = new Date(ligne.date_achat);
  finLe.setFullYear(finLe.getFullYear() + duree);

  return {
    id: ligne.id,
    type: ligne.type,
    nom: ligne.nom,
    cout,
    dateAchat: jourSeul(ligne.date_achat),
    dureeAnnees: duree,
    // Le matériel se raconte en bandes, le bâtiment en mois : chacun
    // dans l'unité où la règle a été posée.
    partParBande: estMateriel ? Math.round(cout / bandesTotal) : null,
    mensuel: estMateriel ? null : Math.round(cout / (duree * 12)),
    bandesTotal,
    bandesPortees: portees,
    bandesRestantes: estMateriel ? bandesTotal - portees : null,
    finLe: finLe.toISOString().slice(0, 10),
    termine: estMateriel ? portees >= bandesTotal : finLe <= new Date(),
  };
}

function enveloppeLocation(ligne) {
  return {
    id: ligne.id,
    nom: ligne.nom,
    montant: Number(ligne.montant),
    mode: ligne.mode,
    debut: jourSeul(ligne.debut),
    fin: ligne.fin ? jourSeul(ligne.fin) : null,
    termine: ligne.fin ? jourSeul(ligne.fin) < new Date().toLocaleDateString("sv-SE") : false,
  };
}

// GET /api/proprietaire/charges-ferme
async function chargesDeLaFerme(req, res) {
  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const bandesParAn = Number(ferme.bandes_par_an);

    const [investissements, locations, poulaillers] = await Promise.all([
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
      pool.query(
        "SELECT * FROM locations WHERE ferme_id = $1 ORDER BY debut DESC",
        [ferme.id]
      ),
      pool.query(
        "SELECT id, nom, bandes_par_an FROM poulaillers WHERE ferme_id = $1 ORDER BY nom",
        [ferme.id]
      ),
    ]);

    res.json({
      ferme: { id: ferme.id, nom: ferme.nom },
      // Le diviseur du matériel, et le détail qui l'explique : sans lui,
      // « 16 667 F par bande » pour un matériel de 600 000 F reste
      // incompréhensible.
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
    });
  } catch (erreur) {
    console.error("Erreur charges de la ferme :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

function lireInvestissement(corps) {
  const type = String(corps.type ?? "").trim();
  const nom = String(corps.nom ?? "").trim();
  const cout = Number(corps.cout);
  const dateAchat = String(corps.dateAchat ?? "").trim();
  const dureeAnnees = Number(corps.dureeAnnees);

  if (!TYPES.includes(type)) return { erreur: "Type d'investissement inconnu." };
  if (!nom) return { erreur: "Donnez un nom à cet investissement." };
  if (!Number.isFinite(cout) || cout <= 0) return { erreur: "Le coût est obligatoire." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateAchat)) return { erreur: "La date d'achat est obligatoire." };
  // Une date d'achat dans le futur ferait porter l'amortissement par
  // aucune bande, sans que personne comprenne pourquoi.
  if (dateAchat > new Date().toLocaleDateString("sv-SE")) {
    return { erreur: "La date d'achat ne peut pas être dans le futur." };
  }
  if (!Number.isInteger(dureeAnnees) || dureeAnnees < 1 || dureeAnnees > 30) {
    return { erreur: "La durée doit être comprise entre 1 et 30 ans." };
  }
  return { valeurs: { type, nom, cout, dateAchat, dureeAnnees } };
}

function lireLocation(corps) {
  const nom = String(corps.nom ?? "").trim();
  const montant = Number(corps.montant);
  const mode = String(corps.mode ?? "").trim();
  const debut = String(corps.debut ?? "").trim();
  const fin = corps.fin ? String(corps.fin).trim() : null;

  if (!nom) return { erreur: "Donnez un nom à cette location." };
  if (!Number.isFinite(montant) || montant <= 0) return { erreur: "Le montant est obligatoire." };
  if (!MODES.includes(mode)) return { erreur: "Choisissez un loyer mensuel ou par bande." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(debut)) return { erreur: "La date de début est obligatoire." };
  if (fin && !/^\d{4}-\d{2}-\d{2}$/.test(fin)) return { erreur: "Date de fin invalide." };
  if (fin && fin < debut) return { erreur: "La fin ne peut pas précéder le début." };
  return { valeurs: { nom, montant, mode, debut, fin } };
}

// POST /api/proprietaire/investissements
async function ajouterInvestissement(req, res) {
  const { erreur, valeurs } = lireInvestissement(req.body ?? {});
  if (erreur) return res.status(400).json({ erreur });

  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const { rows } = await pool.query(
      `INSERT INTO investissements (ferme_id, type, nom, cout, date_achat, duree_annees)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [ferme.id, valeurs.type, valeurs.nom, valeurs.cout, valeurs.dateAchat, valeurs.dureeAnnees]
    );

    res.status(201).json(
      enveloppeInvestissement(rows[0], Number(ferme.bandes_par_an), 0)
    );
  } catch (err) {
    console.error("Erreur ajout d'un investissement :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// PATCH /api/proprietaire/investissements/:id
async function modifierInvestissement(req, res) {
  const { erreur, valeurs } = lireInvestissement(req.body ?? {});
  if (erreur) return res.status(400).json({ erreur });

  try {
    const existant = await ligneDeLaFerme("investissements", req.params.id, req.utilisateur.id);
    if (!existant) return res.status(404).json({ erreur: "Investissement introuvable." });

    const { rows } = await pool.query(
      `UPDATE investissements
          SET type = $2, nom = $3, cout = $4, date_achat = $5, duree_annees = $6
        WHERE id = $1 RETURNING *`,
      [existant.id, valeurs.type, valeurs.nom, valeurs.cout, valeurs.dateAchat, valeurs.dureeAnnees]
    );

    const ferme = await fermeDu(req.utilisateur.id);
    res.json(enveloppeInvestissement(rows[0], Number(ferme.bandes_par_an), 0));
  } catch (err) {
    console.error("Erreur modification d'un investissement :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// DELETE /api/proprietaire/investissements/:id
async function supprimerInvestissement(req, res) {
  try {
    const existant = await ligneDeLaFerme("investissements", req.params.id, req.utilisateur.id);
    if (!existant) return res.status(404).json({ erreur: "Investissement introuvable." });

    // Les bilans des bandes passées changent : l'amortissement en est
    // retiré. C'est voulu — un investissement supprimé est un
    // investissement qui n'aurait jamais dû peser sur elles.
    await pool.query("DELETE FROM investissements WHERE id = $1", [existant.id]);
    res.json({ supprime: existant.id });
  } catch (err) {
    console.error("Erreur suppression d'un investissement :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/proprietaire/locations
async function ajouterLocation(req, res) {
  const { erreur, valeurs } = lireLocation(req.body ?? {});
  if (erreur) return res.status(400).json({ erreur });

  try {
    const ferme = await fermeDu(req.utilisateur.id);
    if (!ferme) return res.status(404).json({ erreur: "Aucune ferme." });

    const { rows } = await pool.query(
      `INSERT INTO locations (ferme_id, nom, montant, mode, debut, fin)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [ferme.id, valeurs.nom, valeurs.montant, valeurs.mode, valeurs.debut, valeurs.fin]
    );

    res.status(201).json(enveloppeLocation(rows[0]));
  } catch (err) {
    console.error("Erreur ajout d'une location :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// PATCH /api/proprietaire/locations/:id
async function modifierLocation(req, res) {
  const { erreur, valeurs } = lireLocation(req.body ?? {});
  if (erreur) return res.status(400).json({ erreur });

  try {
    const existante = await ligneDeLaFerme("locations", req.params.id, req.utilisateur.id);
    if (!existante) return res.status(404).json({ erreur: "Location introuvable." });

    const { rows } = await pool.query(
      `UPDATE locations SET nom = $2, montant = $3, mode = $4, debut = $5, fin = $6
        WHERE id = $1 RETURNING *`,
      [existante.id, valeurs.nom, valeurs.montant, valeurs.mode, valeurs.debut, valeurs.fin]
    );

    res.json(enveloppeLocation(rows[0]));
  } catch (err) {
    console.error("Erreur modification d'une location :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// DELETE /api/proprietaire/locations/:id
async function supprimerLocation(req, res) {
  try {
    const existante = await ligneDeLaFerme("locations", req.params.id, req.utilisateur.id);
    if (!existante) return res.status(404).json({ erreur: "Location introuvable." });

    await pool.query("DELETE FROM locations WHERE id = $1", [existante.id]);
    res.json({ supprime: existante.id });
  } catch (err) {
    console.error("Erreur suppression d'une location :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// PATCH /api/proprietaire/poulaillers/:poulaillerId/bandes-par-an
async function reglerBandesParAn(req, res) {
  const bandesParAn = Number(req.body?.bandesParAn);
  if (!Number.isInteger(bandesParAn) || bandesParAn < 1 || bandesParAn > 12) {
    return res.status(400).json({ erreur: "Indiquez entre 1 et 12 bandes par an." });
  }

  try {
    const { rowCount } = await pool.query(
      `UPDATE poulaillers pl SET bandes_par_an = $3
        FROM fermes f
       WHERE pl.id = $1 AND f.id = pl.ferme_id AND f.proprietaire_id = $2`,
      [req.params.poulaillerId, req.utilisateur.id, bandesParAn]
    );
    if (rowCount === 0) return res.status(404).json({ erreur: "Poulailler introuvable." });

    // Ce réglage change la part de chaque matériel sur chaque bande de
    // la ferme : l'écran doit se recharger derrière.
    res.json({ bandesParAn });
  } catch (err) {
    console.error("Erreur réglage des bandes par an :", err);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = {
  // Partagés avec le contrôleur admin : SEDAP saisit et corrige les
  // mêmes charges, sur la ferme d'un client (Mengué, 16 déc. 2026).
  DUREE_PAR_DEFAUT,
  enveloppeInvestissement,
  enveloppeLocation,
  lireInvestissement,
  lireLocation,
  chargesDeLaFerme,
  ajouterInvestissement,
  modifierInvestissement,
  supprimerInvestissement,
  ajouterLocation,
  modifierLocation,
  supprimerLocation,
  reglerBandesParAn,
};
