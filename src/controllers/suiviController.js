// Contrôleur "suivi" — Vaccination, Pesage et Produits utilisés (CDC
// section VI et VIII). Ces trois éléments partagent une caractéristique
// commune : ils sont STOCK-AWARE — on vérifie/décrémente le stock réel
// du poulailler avant de les accepter (cohérent avec la logique déjà
// construite côté frontend).
//
// Règle Vaccination (décision Ndeye) : confirmer un vaccin fait
// DÉCRÉMENTE le stock ET l'enregistre automatiquement comme "produit
// utilisé", sans que l'ouvrier ait à le redéclarer séparément.
const pool = require("../db/pool");
const { obtenirPoulaillerOuvrier } = require("../utils/poulailler");
const {
  flaconsParFormat,
  proposerFlacons,
  totalDoses,
  totalFlacons,
} = require("../services/flacons");

// Table de référence poids/âge — CDC section VI.1 (même table que
// lib/pesageTable.js côté frontend, dupliquée ici pour calculer
// dans_fourchette côté serveur plutôt que de faire confiance au client)
const TABLE_PESAGE = [
  { jour: 0, min: 35, max: null },
  { jour: 7, min: 160, max: 220 },
  { jour: 14, min: 450, max: 600 },
  { jour: 21, min: 800, max: 1000 },
  { jour: 28, min: 1250, max: 1550 },
  { jour: 35, min: 1700, max: 2200 },
];

function getReferencePesage(jour) {
  const passees = TABLE_PESAGE.filter((r) => r.jour <= jour);
  return passees[passees.length - 1] || TABLE_PESAGE[0];
}

// Doses nécessaires pour vacciner TOUTE la bande, arrondi au flacon
// supérieur par tranche de 500 doses — barème donné par Ndeye/Mengué :
//   1-500 sujets    -> 500 doses
//   501-1000 sujets -> 1000 doses (1 flacon de 1000, ou 2 de 500)
//   1001-1500       -> 1500 doses
//   1501-2000       -> 2000 doses
// ...et ainsi de suite par tranche de 500 au-delà (le principe est le
// même : on ne peut pas ouvrir "un demi-flacon", donc on arrondit
// toujours au multiple de 500 supérieur). Le stock est suivi en NOMBRE
// DE DOSES (colonne stock_produits.quantite, unite = 'doses'), pas en
// nombre de flacons, donc cette valeur se déduit directement du stock.
const PAS_DOSE = 500;
function calculerDosesNecessaires(sujetsRestants) {
  const sujets = Math.max(0, sujetsRestants || 0);
  return Math.max(PAS_DOSE, Math.ceil(sujets / PAS_DOSE) * PAS_DOSE);
}

async function obtenirSujetsRestants(client, bandeId) {
  const resultatBande = await client.query(
    "SELECT poussins_recus, morts_a_larrivee FROM bandes WHERE id = $1",
    [bandeId]
  );
  if (resultatBande.rows.length === 0) {
    throw { statut: 404, message: "Bande introuvable." };
  }
  const bande = resultatBande.rows[0];

  const [resultatMortalite, resultatVentes] = await Promise.all([
    client.query("SELECT COALESCE(SUM(mortalite), 0) AS total FROM saisies_mortalite WHERE bande_id = $1", [bandeId]),
    client.query("SELECT COALESCE(SUM(quantite), 0) AS total FROM ventes WHERE bande_id = $1", [bandeId]),
  ]);

  const mortaliteTotale = bande.morts_a_larrivee + parseInt(resultatMortalite.rows[0].total, 10);
  const ventesTotales = parseInt(resultatVentes.rows[0].total, 10);
  return bande.poussins_recus - mortaliteTotale - ventesTotales;
}

// POST /api/bandes/:bandeId/vaccinations
// Body : { jourBande, vaccinNom, varianteId? }
// varianteId optionnel : certaines entrées du programme (Vitamine
// seule, sans vaccin nommé) ne correspondent à aucune variante de la
// catégorie stock "vaccin" — dans ce cas, pas de vérification de stock
// (cohérent avec VaccinationForm.jsx côté frontend).
async function enregistrerVaccination(req, res) {
  const { bandeId } = req.params;
  const { jourBande, vaccinNom, varianteId } = req.body;

  if (!jourBande || !vaccinNom) {
    return res.status(400).json({ erreur: "jourBande et vaccinNom sont requis." });
  }

  const client = await pool.connect();
  try {
    const poulaillerId = await obtenirPoulaillerOuvrier(req.ouvrierId);
    await client.query("BEGIN");

    let stockProduitId = null;
    let dosesNecessaires = null;
    let dosesUtilisees = null;
    let dosesParFlacon = null;
    let flaconsNecessaires = null;
    let flaconsUtilises = null;
    let detailFlacons = null;
    if (varianteId) {
      const sujetsRestants = await obtenirSujetsRestants(client, bandeId);

      const resultatStock = await client.query(
        `SELECT sp.id, sp.quantite,
                (SELECT sr.doses_par_unite
                   FROM stock_receptions sr
                  WHERE sr.stock_produit_id = sp.id AND sr.doses_par_unite IS NOT NULL
                  ORDER BY sr.date_reception DESC, sr.id DESC
                  LIMIT 1) AS doses_par_flacon
           FROM stock_produits sp
          WHERE sp.poulailler_id = $1 AND sp.produit_id = 'vaccin' AND sp.variante_id = $2`,
        [poulaillerId, varianteId]
      );
      if (resultatStock.rows.length === 0) {
        throw { statut: 400, message: "Vaccin inconnu dans le stock." };
      }
      const stock = resultatStock.rows[0];
      stockProduitId = stock.id;

      // ON COMPTE EN FLACONS ENTIERS, ET PAR CONTENANCE (Ndeye, 16 nov.
      // 2026). Un flacon ne se divise pas, et deux formats cohabitent :
      // pour 4 092 sujets, 4 flacons de 1 000 plus un de 500 couvrent
      // l'effectif en perdant 408 doses, là où 5 flacons de 1 000 en
      // perdraient 908. Raisonner en doses produisait des messages que
      // personne ne pouvait suivre.
      const formats = await flaconsParFormat(client, stockProduitId);

      // Le responsable a le dernier mot sur ce qu'il a réellement ouvert
      // (son idée) : l'application propose, il décide. À défaut, on prend
      // la proposition — un parcours hors ligne rejoué plus tard peut
      // très bien arriver sans détail.
      const demande = Array.isArray(req.body.flacons) ? req.body.flacons : null;
      detailFlacons = demande
        ? demande
            .map((l) => ({ doses: Number(l.doses), flacons: Math.max(0, Number(l.flacons) || 0) }))
            .filter((l) => Number.isFinite(l.doses) && l.doses > 0 && l.flacons > 0)
        : proposerFlacons(formats, sujetsRestants);

      // On ne retire jamais plus de flacons qu'il n'y en a sur l'étagère,
      // même si l'écran en demande davantage : une saisie hors ligne peut
      // être rejouée après qu'un autre flacon a été consommé.
      detailFlacons = detailFlacons
        .map((l) => {
          const dispo = formats.find((f) => f.doses === l.doses)?.disponibles ?? 0;
          return { doses: l.doses, flacons: Math.min(l.flacons, dispo) };
        })
        .filter((l) => l.flacons > 0);

      const propositionComplete = proposerFlacons(formats, sujetsRestants);
      flaconsNecessaires = totalFlacons(propositionComplete);
      flaconsUtilises = totalFlacons(detailFlacons);
      dosesNecessaires = sujetsRestants;
      // Gardée pour les messages quand un seul format est en jeu.
      dosesParFlacon = detailFlacons[0]?.doses ?? formats[0]?.doses ?? null;

      // ON N'INTERDIT PLUS LA VACCINATION FAUTE DE DOSES (décision Ndeye,
      // 14 nov. 2026). Le refus laissait le responsable sans issue : sur
      // la bande n° 1 du Bâtiment 1, 4 000 doses reçues pour 4 092 sujets
      // — donc 4 500 doses « nécessaires » après arrondi — il s'est
      // retrouvé bloqué, est allé marquer sa vaccination dans « Produits
      // utilisés », et l'acte n'a jamais été enregistré nulle part.
      //
      // On déduit donc ce qui reste et on enregistre l'acte. L'écart est
      // conservé : c'est lui qui dit à SEDAP qu'une bande a été vaccinée
      // à court de doses, ce qu'aucun stock ne raconte après coup.
      // Des flacons entiers, jamais des doses à l'unité. Le reste d'un
      // flacon entamé est perdu, pas remis en stock.
      dosesUtilisees = Math.min(Number(stock.quantite), totalDoses(detailFlacons));

      if (dosesUtilisees > 0) {
        await client.query(
          "UPDATE stock_produits SET quantite = quantite - $1 WHERE id = $2",
          [dosesUtilisees, stockProduitId]
        );
      }
    }

    const resultatVaccination = await client.query(
      `INSERT INTO vaccinations (bande_id, jour_bande, vaccin_nom, date_saisie,
                                 doses_utilisees, doses_necessaires,
                                 doses_par_flacon, flacons_utilises, flacons_necessaires,
                                 stock_produit_id, flacons_detail)
       VALUES ($1, $2, $3, CURRENT_DATE, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [bandeId, jourBande, vaccinNom, dosesUtilisees, dosesNecessaires,
       dosesParFlacon, flaconsUtilises, flaconsNecessaires,
       stockProduitId, detailFlacons ? JSON.stringify(detailFlacons) : null]
    );

    // Enregistré automatiquement comme "produit utilisé" — l'ouvrier
    // n'a pas à le redéclarer dans l'écran "Produits utilisés"
    // (décision Ndeye). Quantité = le nombre de doses réellement
    // utilisées pour toute la bande, pas un forfait de 1.
    if (stockProduitId && dosesUtilisees > 0) {
      await client.query(
        `INSERT INTO produits_utilises (bande_id, stock_produit_id, quantite, date_saisie)
         VALUES ($1, $2, $3, CURRENT_DATE)`,
        [bandeId, stockProduitId, dosesUtilisees]
      );
    }

    await client.query("COMMIT");

    // Le manque est renvoyé tel quel : l'écran doit pouvoir le dire au
    // responsable sur-le-champ, pas le laisser croire que tout va bien.
    const manqueFlacons =
      flaconsNecessaires === null ? 0 : flaconsNecessaires - (flaconsUtilises ?? 0);
    res.status(201).json({
      ...resultatVaccination.rows[0],
      doses_utilisees: dosesUtilisees,
      doses_necessaires: dosesNecessaires,
      doses_par_flacon: dosesParFlacon,
      flacons_utilises: flaconsUtilises,
      flacons_necessaires: flaconsNecessaires,
      flacons_detail: detailFlacons,
      flacons_manquants: manqueFlacons > 0 ? manqueFlacons : 0,
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    if (erreur.statut) {
      return res.status(erreur.statut).json({ erreur: erreur.message });
    }
    console.error("Erreur enregistrement vaccination :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

// POST /api/bandes/:bandeId/pesages
// Body : { jourBande, poidsG }
// Ne consomme aucun stock — juste comparé à la table de référence.
// Note CDC : hors fourchette n'empêche PAS l'enregistrement (juste une
// alerte visuelle côté frontend).
/**
 * Déclarer un traitement du programme : vitamine, antistress,
 * anticoccidien.
 *
 * MÊME TABLE QUE LA VACCINATION, et ce n'est pas un raccourci : du point
 * de vue du programme sanitaire, un traitement administré est un acte
 * réalisé, exactement comme un vaccin. La vue programme_bandes lit déjà
 * `vaccinations` pour tout acte qui n'est pas un pesage, en comparant
 * `vaccin_nom` au nom de l'acte. Déclarer sous le nom exact de l'acte
 * suffit donc à le faire passer au vert, sans toucher à la vue.
 *
 * LE STOCK SE DÉDUIT TOUJOURS, sans case à cocher ni question (décision
 * Ndeye, 22 nov. 2026) : déclarer l'acte EST la déduction. Une case
 * séparée serait oubliée un jour ou l'autre, et le stock mentirait sans
 * que personne ne s'en aperçoive.
 *
 * DEUX SOURCES POSSIBLES. Le produit vient du catalogue (vitamines,
 * antistress) ou des « autres produits » que le responsable a ajoutés
 * lui-même. Cette seconde porte n'est pas un luxe : le programme prévoit
 * un anticoccidien à J18-J20 et il n'en existe aucun au catalogue — il
 * s'achète en pharmacie.
 */
/**
 * LE POT ENTAMÉ (Mengué, 12 déc. 2026).
 *
 * Une vitamine se vend en pot d'un kilo. Sur un traitement de cinq
 * jours on entame le pot sans le finir, et personne ne sait dire combien
 * de grammes il a versé — on le lui demandait pourtant, d'où les
 * quantités fausses relevées dans le stock.
 *
 * Désormais le pot sort du stock EN ENTIER le jour où il est ouvert, et
 * il est imputé à la bande qui l'ouvre. Les jours suivants, le
 * responsable déclare l'acte et rien ne bouge dans le stock : le pot est
 * déjà sorti. Il ne répond qu'à une question, au moment où il a le pot
 * en main — celui-ci ou un nouveau — et jamais en grammes.
 *
 * Si un reste sert plus tard à une autre bande, cette bande-là ne le
 * repaie pas. C'est une imprécision assumée : la seule façon de faire
 * mieux serait de demander des grammes.
 */
async function enregistrerTraitement(req, res) {
  const { bandeId } = req.params;
  const { jourBande, acteNom, quantite } = req.body;
  const estAutre = Boolean(req.body.estAutre);
  const produitId = req.body.produitId ?? null;
  const varianteId = req.body.varianteId ?? null;
  const autreProduitId = req.body.autreProduitId ?? null;
  // 'nouveau' : il ouvre un pot, qui sort du stock.
  // 'entame'  : il continue celui qui est ouvert, rien ne sort.
  // absent    : ancienne application, qui envoie encore une quantité.
  const pot = req.body.pot ?? null;

  if (!jourBande || !acteNom) {
    return res.status(400).json({ erreur: "jourBande et acteNom sont requis." });
  }
  if (pot && pot !== "nouveau" && pot !== "entame") {
    return res.status(400).json({ erreur: "Réponse inattendue sur le pot." });
  }
  // Un pot ouvert sort en un exemplaire ; un pot déjà entamé ne fait rien
  // sortir du tout.
  const quantiteNombre = pot ? (pot === "nouveau" ? 1 : 0) : Number(quantite);
  if (!pot && (!Number.isFinite(quantiteNombre) || quantiteNombre <= 0)) {
    return res.status(400).json({ erreur: "La quantité utilisée est requise." });
  }

  const client = await pool.connect();
  try {
    const poulaillerId = await obtenirPoulaillerOuvrier(req.ouvrierId);
    await client.query("BEGIN");

    // Le même acte déclaré deux fois déduirait le stock deux fois. Le cas
    // n'est pas théorique : hors ligne, la file d'attente peut renvoyer
    // une requête déjà passée. On répond alors « c'est déjà enregistré »
    // plutôt que d'ajouter une seconde ligne.
    const dejaFait = await client.query(
      `SELECT id FROM vaccinations
        WHERE bande_id = $1 AND lower(vaccin_nom) = lower($2) AND jour_bande = $3`,
      [bandeId, acteNom, jourBande]
    );
    if (dejaFait.rows.length > 0) {
      await client.query("ROLLBACK");
      return res.status(200).json({
        id: dejaFait.rows[0].id,
        deja: true,
        message: `${acteNom} était déjà déclaré pour ce jour.`,
      });
    }

    let stockProduitId = null;
    let stockAutreId = null;

    if (estAutre) {
      const trouve = await client.query(
        `SELECT id, quantite, COALESCE(nom, 'ce produit') AS nom
           FROM stock_autres_produits
          WHERE id = $1 AND poulailler_id = $2`,
        [autreProduitId, poulaillerId]
      );
      if (trouve.rows.length === 0) {
        throw { statut: 400, message: "Produit introuvable dans votre stock." };
      }
      const stock = trouve.rows[0];
      if (quantiteNombre > 0 && Number(stock.quantite) < quantiteNombre) {
        throw {
          statut: 409,
          message: `Stock insuffisant : il reste ${stock.quantite} de ${stock.nom}.`,
        };
      }
      if (quantiteNombre > 0) {
        await client.query(
          "UPDATE stock_autres_produits SET quantite = quantite - $1 WHERE id = $2",
          [quantiteNombre, stock.id]
        );
      }
      stockAutreId = stock.id;
    } else {
      if (!produitId || !varianteId) {
        throw { statut: 400, message: "Le produit utilisé est requis." };
      }
      const trouve = await client.query(
        `SELECT id, quantite, nom FROM stock_produits
          WHERE poulailler_id = $1 AND produit_id = $2 AND variante_id = $3`,
        [poulaillerId, produitId, varianteId]
      );
      if (trouve.rows.length === 0) {
        throw { statut: 400, message: `Produit inconnu : ${produitId}.${varianteId}` };
      }
      const stock = trouve.rows[0];
      if (quantiteNombre > 0 && Number(stock.quantite) < quantiteNombre) {
        throw {
          statut: 409,
          message: `Stock insuffisant : il reste ${stock.quantite} ${stock.nom}.`,
        };
      }
      if (quantiteNombre > 0) {
        await client.query("UPDATE stock_produits SET quantite = quantite - $1 WHERE id = $2", [
          quantiteNombre,
          stock.id,
        ]);
      }
      stockProduitId = stock.id;
    }

    // Le pot : on referme celui d'avant, on ouvre le nouveau. Fermer
    // d'abord est ce qui rattrape l'oubli — le responsable qui a vidé un
    // pot sans le dire le signale implicitement en en ouvrant un autre.
    const colonnePot = stockProduitId ? "stock_produit_id" : "stock_autre_produit_id";
    const produitPotId = stockProduitId ?? stockAutreId;

    if (pot === "nouveau") {
      await client.query(
        `UPDATE pots_entames SET ferme_le = CURRENT_DATE
          WHERE ${colonnePot} = $1 AND ferme_le IS NULL`,
        [produitPotId]
      );
      await client.query(
        `INSERT INTO pots_entames (${colonnePot}, bande_id) VALUES ($1, $2)`,
        [produitPotId, bandeId]
      );
    } else if (pot === "entame") {
      const ouvert = await client.query(
        `SELECT id FROM pots_entames
          WHERE ${colonnePot} = $1 AND ferme_le IS NULL`,
        [produitPotId]
      );
      if (ouvert.rows.length === 0) {
        throw { statut: 409, message: "Aucun pot entamé pour ce produit." };
      }
    }

    const insere = await client.query(
      `INSERT INTO vaccinations
         (bande_id, jour_bande, vaccin_nom, stock_produit_id,
          stock_autre_produit_id, quantite_utilisee)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [
        bandeId,
        jourBande,
        acteNom,
        stockProduitId,
        stockAutreId,
        // Rien n'est sorti du stock ce jour-là quand le pot était déjà
        // ouvert : NULL, et non zéro, qui se lirait comme « on a mesuré
        // zéro gramme ».
        quantiteNombre > 0 ? quantiteNombre : null,
      ]
    );

    // La SORTIE DE STOCK, en plus de l'acte. Le vaccin le faisait déjà ;
    // le traitement, non — il retirait la quantité du stock sans laisser
    // de ligne dans « Produits utilisés ». Résultat : l'antistress donné
    // n'apparaissait nulle part sur la fiche de la bande, et il n'y avait
    // donc rien à corriger quand le responsable s'était trompé (relevé
    // par Mengué, 29 nov. 2026).
    // Pas de sortie de stock le jour où l'on continue un pot déjà ouvert :
    // il a été imputé à la bande le jour de son ouverture.
    let ligneUtilisee = null;
    if (quantiteNombre > 0) {
      ligneUtilisee = await client.query(
        `INSERT INTO produits_utilises (bande_id, ${colonnePot}, quantite, date_saisie)
         VALUES ($1, $2, $3, CURRENT_DATE) RETURNING id`,
        [bandeId, produitPotId, quantiteNombre]
      );
    }

    await client.query("COMMIT");
    // L'écran s'en sert pour proposer « je me suis trompé de quantité »
    // dans la foulée, sans faire relire toute la journée au responsable.
    res.status(201).json({
      ...insere.rows[0],
      ligne_utilisee_id: ligneUtilisee ? ligneUtilisee.rows[0].id : null,
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    if (erreur.statut) {
      return res.status(erreur.statut).json({ erreur: erreur.message });
    }
    console.error("Erreur enregistrement du traitement :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

async function enregistrerPesage(req, res) {
  const { bandeId } = req.params;
  const { jourBande, poidsG } = req.body;

  if (!jourBande || !poidsG || poidsG <= 0) {
    return res.status(400).json({ erreur: "jourBande et poidsG (positif) sont requis." });
  }

  try {
    const reference = getReferencePesage(jourBande);
    const dansFourchette = poidsG >= reference.min && (reference.max === null || poidsG <= reference.max);

    const resultat = await pool.query(
      `INSERT INTO pesages (bande_id, jour_bande, poids_g, dans_fourchette, date_saisie)
       VALUES ($1, $2, $3, $4, CURRENT_DATE) RETURNING *`,
      [bandeId, jourBande, poidsG, dansFourchette]
    );

    res.status(201).json(resultat.rows[0]);
  } catch (erreur) {
    console.error("Erreur enregistrement pesage :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  }
}

// POST /api/bandes/:bandeId/produits-utilises
// Body : { lignes: [{ produitId, varianteId, quantite }] } — Gaz,
// Litière, Vitamines, Antistress, Vaccin (déclaration manuelle, écran
// "Produits utilisés"). Décrémente le stock pour chaque ligne.
async function enregistrerProduitsUtilises(req, res) {
  const { bandeId } = req.params;
  const { lignes } = req.body;

  if (!Array.isArray(lignes) || lignes.length === 0) {
    return res.status(400).json({ erreur: "Au moins une ligne est requise." });
  }

  const client = await pool.connect();
  try {
    const poulaillerId = await obtenirPoulaillerOuvrier(req.ouvrierId);
    await client.query("BEGIN");

    const lignesTraitees = [];
    for (const ligne of lignes) {
      // Retour Ndeye : la catégorie "Autre" (nom libre, table à part
      // stock_autres_produits) était jusqu'ici impossible à déclarer ici
      // — chaque ligne précise maintenant explicitement de laquelle des
      // deux tables il s'agit.
      if (ligne.estAutre) {
        const resultatStock = await client.query(
          "SELECT id, quantite FROM stock_autres_produits WHERE id = $1 AND poulailler_id = $2",
          [ligne.autreProduitId, poulaillerId]
        );
        if (resultatStock.rows.length === 0) {
          throw { statut: 400, message: `Produit "Autre" introuvable (id ${ligne.autreProduitId}).` };
        }
        const stock = resultatStock.rows[0];
        if (stock.quantite < ligne.quantite) {
          throw { statut: 409, message: `Stock insuffisant (${stock.quantite} disponible).` };
        }

        await client.query("UPDATE stock_autres_produits SET quantite = quantite - $1 WHERE id = $2", [ligne.quantite, stock.id]);

        const resultatLigne = await client.query(
          `INSERT INTO produits_utilises (bande_id, stock_autre_produit_id, quantite, date_saisie)
           VALUES ($1, $2, $3, CURRENT_DATE) RETURNING *`,
          [bandeId, stock.id, ligne.quantite]
        );
        lignesTraitees.push(resultatLigne.rows[0]);
        continue;
      }

      const resultatStock = await client.query(
        "SELECT id, quantite FROM stock_produits WHERE poulailler_id = $1 AND produit_id = $2 AND variante_id = $3",
        [poulaillerId, ligne.produitId, ligne.varianteId]
      );
      if (resultatStock.rows.length === 0) {
        throw { statut: 400, message: `Produit inconnu : ${ligne.produitId}.${ligne.varianteId}` };
      }
      const stock = resultatStock.rows[0];
      if (stock.quantite < ligne.quantite) {
        throw { statut: 409, message: `Stock insuffisant pour ${ligne.produitId}.${ligne.varianteId} (${stock.quantite} disponible).` };
      }

      await client.query("UPDATE stock_produits SET quantite = quantite - $1 WHERE id = $2", [ligne.quantite, stock.id]);

      const resultatLigne = await client.query(
        `INSERT INTO produits_utilises (bande_id, stock_produit_id, quantite, date_saisie)
         VALUES ($1, $2, $3, CURRENT_DATE) RETURNING *`,
        [bandeId, stock.id, ligne.quantite]
      );
      lignesTraitees.push(resultatLigne.rows[0]);
    }

    await client.query("COMMIT");
    res.status(201).json(lignesTraitees);
  } catch (erreur) {
    await client.query("ROLLBACK");
    if (erreur.statut) {
      return res.status(erreur.statut).json({ erreur: erreur.message });
    }
    console.error("Erreur enregistrement produits utilisés :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

// PATCH /api/bandes/:bandeId/produits-utilises/:ligneId
// Body : { quantite } — la quantité réellement utilisée. Zéro retire la
// ligne et rend tout au stock.
//
// POURQUOI. Déclarer un traitement déduit le stock sur-le-champ, sans
// case à cocher — c'est voulu. Mais une fois déclaré, le responsable
// n'avait plus aucun moyen de se reprendre : il saisissait un sachet,
// s'apercevait qu'il en avait donné deux, et la carte du rappel avait
// déjà disparu de son accueil (relevé par Mengué, 29 nov. 2026).
//
// LE MÊME JOUR SEULEMENT. Passé minuit, la correction appartient à
// SEDAP, qui la journalise avec son motif : laisser le responsable
// remonter dans le temps ferait bouger des stocks sur des journées déjà
// contrôlées, sans trace. Dans la journée, en revanche, il corrige sa
// propre saisie comme il corrige le reste.
//
// LE STOCK SUIT L'ÉCART, jamais la quantité brute : passer de 1 à 2
// retire un de plus, passer de 2 à 1 en rend un. Et il ne peut pas
// devenir négatif — si c'est la réception qui est fausse, c'est elle
// qu'il faut corriger.
async function corrigerProduitUtilise(req, res) {
  const bandeId = Number(req.params.bandeId);
  const ligneId = Number(req.params.ligneId);
  const quantite = Number(req.body?.quantite);

  if (!Number.isInteger(bandeId) || !Number.isInteger(ligneId)) {
    return res.status(400).json({ erreur: "Identifiant invalide." });
  }
  if (!Number.isFinite(quantite) || quantite < 0) {
    return res.status(400).json({ erreur: "Une quantité positive ou nulle est attendue." });
  }

  const client = await pool.connect();
  try {
    const poulaillerId = await obtenirPoulaillerOuvrier(req.ouvrierId);
    await client.query("BEGIN");

    // La ligne doit être d'aujourd'hui, sur une bande de SON poulailler.
    const { rows } = await client.query(
      `SELECT pu.id, pu.quantite, pu.stock_produit_id, pu.stock_autre_produit_id,
              coalesce(sp.nom, sap.nom) AS nom, sp.unite
         FROM produits_utilises pu
         JOIN bandes b ON b.id = pu.bande_id
         LEFT JOIN stock_produits sp        ON sp.id = pu.stock_produit_id
         LEFT JOIN stock_autres_produits sap ON sap.id = pu.stock_autre_produit_id
        WHERE pu.id = $1 AND pu.bande_id = $2 AND b.poulailler_id = $3
          AND pu.date_saisie = CURRENT_DATE
        FOR UPDATE OF pu`,
      [ligneId, bandeId, poulaillerId]
    );

    const ligne = rows[0];
    if (!ligne) {
      throw {
        statut: 404,
        message:
          "Cette ligne n'est plus modifiable. Demandez la correction à SEDAP.",
      };
    }

    const ancienne = Number(ligne.quantite);
    if (ancienne === quantite) {
      await client.query("COMMIT");
      return res.json({ corrige: false, quantite: ancienne });
    }

    const ecart = quantite - ancienne;
    const table = ligne.stock_produit_id ? "stock_produits" : "stock_autres_produits";
    const stockId = ligne.stock_produit_id ?? ligne.stock_autre_produit_id;

    const { rows: apres } = await client.query(
      `UPDATE ${table} SET quantite = quantite - $1 WHERE id = $2 RETURNING quantite`,
      [ecart, stockId]
    );

    if (apres[0] && Number(apres[0].quantite) < 0) {
      throw {
        statut: 409,
        message: `Vous n'avez pas assez de ${ligne.nom ?? "ce produit"} en stock pour ${quantite}.`,
      };
    }

    if (quantite === 0) {
      await client.query("DELETE FROM produits_utilises WHERE id = $1", [ligneId]);
    } else {
      await client.query("UPDATE produits_utilises SET quantite = $2 WHERE id = $1", [
        ligneId,
        quantite,
      ]);
    }

    // L'ACTE DU PROGRAMME doit raconter la même chose que la sortie de
    // stock. On retrouve le traitement du jour par son produit et sa
    // quantité — quantite_utilisee ne concerne que les traitements, un
    // vaccin renseignant doses_utilisees.
    //
    // À zéro, l'acte est SUPPRIMÉ, pas mis à zéro : c'est ce qui permet
    // au responsable qui s'est trompé de produit de le redéclarer
    // aussitôt. Sans cela, « déjà déclaré pour ce jour » lui barrait la
    // route et il restait avec un acte faux.
    const { rows: actes } = await client.query(
      `SELECT id FROM vaccinations
        WHERE bande_id = $1
          AND date_saisie = CURRENT_DATE
          AND quantite_utilisee = $2
          AND stock_produit_id IS NOT DISTINCT FROM $3
          AND stock_autre_produit_id IS NOT DISTINCT FROM $4
        ORDER BY id DESC
        LIMIT 1`,
      [bandeId, ancienne, ligne.stock_produit_id, ligne.stock_autre_produit_id]
    );

    if (actes[0]) {
      if (quantite === 0) {
        await client.query("DELETE FROM vaccinations WHERE id = $1", [actes[0].id]);
      } else {
        await client.query("UPDATE vaccinations SET quantite_utilisee = $2 WHERE id = $1", [
          actes[0].id,
          quantite,
        ]);
      }
    }

    await client.query("COMMIT");
    res.json({
      corrige: true,
      nom: ligne.nom,
      unite: ligne.unite,
      ancienne,
      quantite,
      retiree: quantite === 0,
      // Vrai quand l'acte du programme repasse « à faire » : l'écran
      // peut alors proposer de le redéclarer avec le bon produit.
      acteRouvert: quantite === 0 && Boolean(actes[0]),
    });
  } catch (erreur) {
    await client.query("ROLLBACK");
    if (erreur.statut) {
      return res.status(erreur.statut).json({ erreur: erreur.message });
    }
    console.error("Erreur correction produit utilisé :", erreur);
    res.status(500).json({ erreur: "Erreur serveur." });
  } finally {
    client.release();
  }
}

module.exports = {
  enregistrerVaccination,
  enregistrerTraitement,
  enregistrerPesage,
  enregistrerProduitsUtilises,
  corrigerProduitUtilise,
};
