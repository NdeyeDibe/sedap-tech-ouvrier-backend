const pool = require("../db/pool");

/**
 * La pesée d'un jour : un échantillon de poids, et la moyenne qu'on en
 * tire — décision Mengué, 9 déc. 2026.
 *
 * POURQUOI ÉCHANTILLONNER PLUTÔT QUE SAISIR UNE MOYENNE. Le responsable
 * calculait la moyenne lui-même avant de la saisir. Une erreur de calcul
 * ne se voyait nulle part et se propageait : le poids moyen nourrit
 * l'indice de conversion, donc la couleur que lisent SEDAP et le
 * propriétaire. Il saisit désormais chaque poids ; la moyenne est
 * l'affaire de la machine.
 *
 * TOUTE LA PESÉE PART EN UNE FOIS. Les poids s'accumulent sur le
 * téléphone pendant que le responsable pèse, et ne partent qu'à la
 * validation. Envoyer chaque sujet séparément, ce serait quarante à cent
 * requêtes au fond d'un poulailler — et hors ligne, la file d'attente
 * n'aurait aucun moyen de retirer un poids mal saisi, puisque son rang
 * est attribué par le serveur. Une pesée est donc une saisie comme les
 * autres : un seul envoi, repris tout seul au retour du réseau.
 */

/**
 * Combien de sujets peser pour cette taille de bande.
 *
 * Ce sont des MINIMUMS : le responsable peut en peser davantage, jamais
 * moins. Au-delà de la dernière tranche connue — Mengué s'arrête à
 * 9 999 — on garde l'exigence de la plus grande : une bande de 12 000
 * sujets ne se juge pas sur moins d'échantillons qu'une de 9 000.
 */
async function echantillonAttendu(effectif) {
  const { rows } = await pool.query(
    `SELECT minimum, conseille
       FROM echantillon_pesee
      WHERE effectif_min <= $1
      ORDER BY effectif_min DESC
      LIMIT 1`,
    [effectif]
  );
  if (rows[0]) return { minimum: rows[0].minimum, conseille: rows[0].conseille };

  // Effectif sous la première tranche (bande vidée, ou saisie à zéro) :
  // on retombe sur la règle la plus légère plutôt que sur rien.
  const { rows: premiere } = await pool.query(
    "SELECT minimum, conseille FROM echantillon_pesee ORDER BY effectif_min LIMIT 1"
  );
  return premiere[0]
    ? { minimum: premiere[0].minimum, conseille: premiere[0].conseille }
    : { minimum: 1, conseille: null };
}

/**
 * Enregistre la pesée d'un jour : les poids un par un, et la moyenne.
 *
 * C'est la ligne de `pesages` qui déclenche le reste — l'acte du
 * programme passe à « fait », et l'indice de conversion se recalcule à
 * la lecture suivante.
 *
 * Renvoie { deja: true, … } si la journée a déjà sa pesée : hors ligne,
 * la file d'attente peut renvoyer une requête déjà passée, et une
 * seconde moyenne pour le même jour fausserait l'indice.
 */
async function enregistrerPesee(bandeId, jour, poids, dateSaisie) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const deja = await client.query(
      "SELECT poids_g, dans_fourchette FROM pesages WHERE bande_id = $1 AND jour_bande = $2",
      [bandeId, jour]
    );
    if (deja.rows.length > 0) {
      await client.query("COMMIT");
      return {
        deja: true,
        moyenneG: Number(deja.rows[0].poids_g),
        dansFourchette: deja.rows[0].dans_fourchette,
      };
    }

    // La moyenne est arrondie au gramme : `pesages.poids_g` est un
    // entier, et la vue programme_bandes s'appuie sur cette colonne. Le
    // détail reste en base pour qui voudra la valeur exacte.
    const somme = poids.reduce((t, p) => t + p, 0);
    const moyenne = Math.round(somme / poids.length);

    // La fourchette attendue ce jour-là, quand le programme en a une :
    // huit des nouveaux jours n'en ont pas encore.
    const { rows: acte } = await client.query(
      `SELECT poids_min_g, poids_max_g
         FROM programme_actes_bande
        WHERE bande_id = $1 AND type = 'pesage' AND jour_debut = $2
        LIMIT 1`,
      [bandeId, jour]
    );
    const bornes = acte[0];
    const dansFourchette =
      bornes && bornes.poids_min_g != null && bornes.poids_max_g != null
        ? moyenne >= bornes.poids_min_g && moyenne <= bornes.poids_max_g
        : null;

    // Les poids individuels, numérotés dans l'ordre où ils ont été pesés.
    await client.query(
      `INSERT INTO pesees_individuelles (bande_id, jour_bande, rang, poids_g)
       SELECT $1, $2, p.rang, p.poids
         FROM unnest($3::numeric[]) WITH ORDINALITY AS p(poids, rang)`,
      [bandeId, jour, poids]
    );

    await client.query(
      `INSERT INTO pesages (bande_id, jour_bande, poids_g, dans_fourchette, date_saisie)
       VALUES ($1, $2, $3, $4, COALESCE($5::date, CURRENT_DATE))`,
      [bandeId, jour, moyenne, dansFourchette, dateSaisie ?? null]
    );

    await client.query("COMMIT");
    return { deja: false, moyenneG: moyenne, nombre: poids.length, dansFourchette };
  } catch (erreur) {
    await client.query("ROLLBACK").catch(() => {});
    throw erreur;
  } finally {
    client.release();
  }
}

module.exports = { echantillonAttendu, enregistrerPesee };
