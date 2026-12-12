// Contrôleur Stock — CDC section VIII. Gère le catalogue de produits
// (déjà initialisé à l'inscription, voir authController.js ->
// seedStockInitial) et les réceptions de stock.
const pool = require("../db/pool");
const { formatAutreLisible } = require("../utils/nomsStock");
const { obtenirPoulaillerOuvrier } = require("../utils/poulailler");
const { flaconsParFormat } = require("../services/flacons");

// GET /api/stock — liste de tous les produits/variantes en stock pour
// le poulailler de l'ouvrier connecté
async function listerStock(req, res) {
  try {
    const poulaillerId = await obtenirPoulaillerOuvrier(req.ouvrierId);
    if (!poulaillerId) {
      return res.status(404).json({ erreur: "Aucun poulailler associé à ce compte." });
    }

    const resultat = await pool.query(
      `SELECT sp.id, sp.produit_id, sp.variante_id, sp.nom, sp.unite, sp.quantite,
              EXISTS (SELECT 1 FROM pots_entames pe
                       WHERE pe.stock_produit_id = sp.id AND pe.ferme_le IS NULL) AS pot_entame
       FROM stock_produits sp
       WHERE sp.poulailler_id = $1
       ORDER BY sp.produit_id, sp.variante_id`,
      [poulaillerId]
    );

    // Les vaccins repartent avec le détail de leurs flacons par
    // contenance. Le stock est tenu en doses, mais un flacon ne se divise
    // pas et deux formats cohabitent : 4 500 doses peuvent être 4 flacons
    // de 1 000 et un de 500, ou 9 de 500 (Ndeye, 16 nov. 2026).
    // Sans ce détail, l'écran ne saurait pas quoi proposer.
    const lignes = await Promise.all(
      resultat.rows.map(async (ligne) =>
        ligne.produit_id === "vaccin"
          ? { ...ligne, formats: await flaconsParFormat(pool, ligne.id) }
          : ligne
      )
    );

    res.json(lignes);
  } catch (erreur) {
    console.error("Erreur liste stock :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/stock/:produitId/reception — enregistre une réception pour
// une ou plusieurs variantes d'une catégorie (CDC VIII.2)
// Body : { provenance?, source?, lignes: [{ varianteId, quantiteRecue, prixUnitaire }] }
// source = "ouvrier" (défaut, prix obligatoire) ou "proprietaire" — le
// propriétaire a déjà commandé et payé lui-même : l'ouvrier ne renseigne
// que la quantité reçue, prix laissé NULL jusqu'à ce que le propriétaire
// le complète depuis son interface (retour Ndeye, sept. 2026).
// Un vaccin s'achète en flacons et se consomme en doses : le stock est
// tenu en doses, la réception compte des flacons. Sans conversion, quatre
// flacons de 1 000 doses donnaient « 4 » en stock, et plus aucune
// vaccination n'était possible (retour Ndeye, sept. 2026).
//
// Les autres produits n'ont pas de contenance : un sac est un sac. Leur
// facteur vaut 1 et rien ne change pour eux.
const PRODUITS_DOSES = ["vaccin"];
const DOSES_ADMISES = [500, 1000];

async function recevoirStock(req, res) {
  const { produitId } = req.params;
  const { provenance, lignes } = req.body;
  const source = req.body.source === "proprietaire" ? "proprietaire" : "ouvrier";
  const produitDose = PRODUITS_DOSES.includes(produitId);

  if (!Array.isArray(lignes) || lignes.length === 0) {
    return res.status(400).json({ erreur: "Au moins une ligne de réception est requise." });
  }
  for (const ligne of lignes) {
    if (!ligne.varianteId || !ligne.quantiteRecue || ligne.quantiteRecue <= 0) {
      return res.status(400).json({ erreur: "Chaque ligne doit avoir une variante et une quantité valides." });
    }
    if (source === "ouvrier" && (!ligne.prixUnitaire || ligne.prixUnitaire <= 0)) {
      return res.status(400).json({ erreur: "Chaque ligne doit avoir un prix unitaire valide." });
    }
    if (produitDose) {
      const doses = Number(ligne.dosesParUnite);
      // On refuse plutôt que de supposer : enregistrer 4 au lieu de 4 000
      // ne se voit qu'au moment de vacciner, quand il est trop tard.
      if (!DOSES_ADMISES.includes(doses)) {
        return res.status(400).json({
          erreur: "Indiquez la contenance des flacons : 500 ou 1 000 doses.",
        });
      }
    }
  }

  const client = await pool.connect();
  try {
    const poulaillerId = await obtenirPoulaillerOuvrier(req.ouvrierId);
    if (!poulaillerId) {
      return res.status(404).json({ erreur: "Aucun poulailler associé à ce compte." });
    }

    await client.query("BEGIN");

    const lignesTraitees = [];
    for (const ligne of lignes) {
      const resultatProduit = await client.query(
        "SELECT id FROM stock_produits WHERE poulailler_id = $1 AND produit_id = $2 AND variante_id = $3",
        [poulaillerId, produitId, ligne.varianteId]
      );
      if (resultatProduit.rows.length === 0) {
        throw new Error(`Produit inconnu : ${produitId}.${ligne.varianteId}`);
      }
      const stockProduitId = resultatProduit.rows[0].id;

      // Ce que la personne a compté (4 flacons) et ce que ça fait dans
      // l'unité du stock (4 000 doses).
      const unites = Number(ligne.quantiteRecue);
      const parUnite = produitDose ? Number(ligne.dosesParUnite) : 1;
      const quantiteStock = unites * parUnite;

      // Le prix saisi est celui d'un flacon ; la table le veut par unité
      // de stock, puisque la vue des dépenses calcule quantité × prix.
      const prixParUnite =
        source === "proprietaire" ? null : Number(ligne.prixUnitaire) / parUnite;

      await client.query(
        "UPDATE stock_produits SET quantite = quantite + $1 WHERE id = $2",
        [quantiteStock, stockProduitId]
      );

      const resultatReception = await client.query(
        `INSERT INTO stock_receptions
           (stock_produit_id, quantite_recue, prix_unitaire, provenance, source,
            unites_recues, doses_par_unite)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          stockProduitId,
          quantiteStock,
          prixParUnite,
          provenance || null,
          source,
          unites,
          produitDose ? parUnite : null,
        ]
      );
      lignesTraitees.push(resultatReception.rows[0]);
    }

    await client.query("COMMIT");
    res.status(201).json(lignesTraitees);
  } catch (erreur) {
    await client.query("ROLLBACK");
    console.error("Erreur réception stock :", erreur);
    res.status(500).json({ erreur: erreur.message || "Erreur serveur." });
  } finally {
    client.release();
  }
}

// GET /api/stock/autres — liste des "autres produits" (nom libre, CDC VIII.2)
async function listerAutresProduits(req, res) {
  try {
    const poulaillerId = await obtenirPoulaillerOuvrier(req.ouvrierId);
    // Chaque écran ne liste que les siens : les médicaments hors
    // catalogue d'un côté, les désinfectants hors catalogue de l'autre.
    // Sans ce filtre, la liste « déjà enregistrés » d'un écran proposait
    // de reprendre un produit qui n'a rien à y faire.
    const categorie = req.query.categorie === "desinfectant" ? "desinfectant" : "medicament";
    const resultat = await pool.query(
      `SELECT sa.*,
              EXISTS (SELECT 1 FROM pots_entames pe
                       WHERE pe.stock_autre_produit_id = sa.id AND pe.ferme_le IS NULL) AS pot_entame
         FROM stock_autres_produits sa
         WHERE sa.poulailler_id = $1 AND sa.categorie = $2
         ORDER BY sa.date_reception DESC`,
      [poulaillerId, categorie]
    );
    // L'unité est stockée en code — « l » — et lue en toutes lettres —
    // « L ». Traduite ici, l'écran du responsable, celui du propriétaire
    // et celui de SEDAP affichent forcément le même mot.
    res.json(
      resultat.rows.map((p) => ({
        ...p,
        contenance: p.contenance === null ? null : Number(p.contenance),
        unite: formatAutreLisible(p.unite, p.contenance),
      }))
    );
  } catch (erreur) {
    console.error("Erreur liste autres produits :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/stock/autres — ajouter un "autre produit" (nom libre)
// Body : { nom?, photoUrl?, quantite, prixUnitaire?, source? } — voir
// recevoirStock ci-dessus pour la règle "source".
//
// LE NOM EST FACULTATIF DEPUIS NOV. 2026, la photo le remplace.
// Le responsable lit et écrit peu : le nom était le seul champ libre de
// l'application, et celui où tout se perdait — « Norflo » pour
// Norfloxacine, quand la saisie n'était pas simplement abandonnée. Il
// photographie donc le produit et ne saisit que des chiffres ; le nom
// est mis ensuite par le propriétaire ou par SEDAP, qui savent lire.
//
// Il faut l'un OU l'autre, jamais rien : sans nom ni photo, la réception
// serait impossible à identifier et personne ne pourrait la rattraper.
// La base porte la même règle (contrainte autre_nom_ou_photo), celle-ci
// n'est là que pour rendre le message compréhensible.
// Les unités proposées au responsable pour un produit hors catalogue.
// Volontairement courtes et concrètes : il lit l'étiquette du bidon qu'il
// tient en main, il ne traduit pas. « unite » reste le repli pour ce qui
// se compte sans se mesurer.
const UNITES_AUTRE = ["ml", "l", "kg", "g", "sachet", "unite"];

async function ajouterAutreProduit(req, res) {
  const { quantite } = req.body;
  const unite = UNITES_AUTRE.includes(req.body.unite) ? req.body.unite : null;
  // La contenance d'UN contenant. Elle n'a de sens que pour une mesure :
  // un sachet ne contient pas « 1 sachet ». Sans elle, le responsable
  // mettait la mesure dans la quantité — 500 ml saisis comme 500 — et la
  // dépense se multipliait par la contenance (relevé le 30 nov. 2026).
  const contenanceBrute = Number(req.body.contenance);
  const contenance =
    unite && unite !== "sachet" && unite !== "unite" && contenanceBrute > 0
      ? contenanceBrute
      : null;
  // Le même écran sert aux médicaments et aux désinfectants hors
  // catalogue ; seule la catégorie les range.
  const categorie = req.body.categorie === "desinfectant" ? "desinfectant" : "medicament";
  const source = req.body.source === "proprietaire" ? "proprietaire" : "ouvrier";
  const prixUnitaire = req.body.prixUnitaire;
  const nom = typeof req.body.nom === "string" && req.body.nom.trim() !== ""
    ? req.body.nom.trim()
    : null;
  const photoUrl = typeof req.body.photoUrl === "string" && req.body.photoUrl.trim() !== ""
    ? req.body.photoUrl.trim()
    : null;

  if (!quantite || quantite <= 0) {
    return res.status(400).json({ erreur: "Une quantité valide est requise." });
  }
  if (!nom && !photoUrl) {
    return res.status(400).json({
      erreur: "Donne un nom au produit, ou prends-le en photo.",
    });
  }
  if (source === "ouvrier" && (!prixUnitaire || prixUnitaire <= 0)) {
    return res.status(400).json({ erreur: "Prix unitaire valide requis." });
  }

  try {
    const poulaillerId = await obtenirPoulaillerOuvrier(req.ouvrierId);
    if (!poulaillerId) {
      return res.status(404).json({ erreur: "Aucun poulailler associé à ce compte." });
    }

    // Deux colonnes, deux métiers (migration 034) :
    //   quantite       = ce qui reste en stock, décrémenté à chaque usage
    //                    déclaré dans « Produits utilisés » ;
    //   quantite_recue = ce qui a été réceptionné, jamais modifié ensuite.
    // C'est la seconde que lit la vue des réceptions, donc le propriétaire
    // et les dépenses de la bande. Avant, une seule colonne faisait les
    // deux : la réception rétrécissait à mesure que le produit était
    // consommé et tombait à 0 quand il était épuisé.
    const resultat = await pool.query(
      `INSERT INTO stock_autres_produits
         (poulailler_id, nom, photo_url, quantite, quantite_recue, prix_unitaire, source, unite, contenance, categorie)
       VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        poulaillerId, nom, photoUrl, quantite,
        source === "proprietaire" ? null : prixUnitaire, source, unite, contenance, categorie,
      ]
    );
    res.status(201).json(resultat.rows[0]);
  } catch (erreur) {
    console.error("Erreur ajout autre produit :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

module.exports = {
  listerStock,
  recevoirStock,
  listerAutresProduits,
  ajouterAutreProduit,
  UNITES_AUTRE,
};
