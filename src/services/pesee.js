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
 * LE BROUILLON EST L'ÉTAT NORMAL. Peser cent sujets prend du temps, et
 * le réseau d'un poulailler tombe. Chaque poids part donc dès qu'il est
 * saisi, et la pesée n'existe comme résultat qu'au moment où le
 * responsable la valide — c'est-à-dire quand une ligne apparaît dans
 * `pesages`. Tant qu'elle n'y est pas, il peut sortir, revenir,
 * continuer.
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
 * L'état de la pesée d'un jour : les poids déjà saisis, ce qu'il en
 * manque, la moyenne provisoire, et si elle est validée.
 */
async function etatPesee(bandeId, jour, effectif) {
  const [poids, validee, attendu] = await Promise.all([
    pool.query(
      `SELECT rang, poids_g FROM pesees_individuelles
        WHERE bande_id = $1 AND jour_bande = $2
        ORDER BY rang`,
      [bandeId, jour]
    ),
    pool.query(
      "SELECT poids_g, date_saisie FROM pesages WHERE bande_id = $1 AND jour_bande = $2",
      [bandeId, jour]
    ),
    echantillonAttendu(effectif),
  ]);

  const liste = poids.rows.map((p) => ({ rang: p.rang, poidsG: Number(p.poids_g) }));
  const somme = liste.reduce((t, p) => t + p.poidsG, 0);

  return {
    jour,
    poids: liste,
    minimum: attendu.minimum,
    conseille: attendu.conseille,
    // La moyenne provisoire, pour que le responsable la voie se stabiliser
    // pendant qu'il pèse. Arrondie comme celle qu'on enregistrera.
    moyenneG: liste.length > 0 ? Math.round(somme / liste.length) : null,
    manquants: Math.max(0, attendu.minimum - liste.length),
    validee: validee.rows.length > 0,
    moyenneValideeG: validee.rows[0] ? Number(validee.rows[0].poids_g) : null,
  };
}

/**
 * Ajoute un poids à la pesée du jour et renvoie le nouvel état.
 *
 * Le rang se calcule en base, dans la même requête : deux saisies
 * envoyées coup sur coup depuis un téléphone qui rattrape sa file
 * d'attente ne peuvent pas se voir attribuer le même numéro.
 */
async function ajouterPoids(bandeId, jour, poidsG) {
  await pool.query(
    `INSERT INTO pesees_individuelles (bande_id, jour_bande, rang, poids_g)
     SELECT $1, $2, coalesce(max(rang), 0) + 1, $3
       FROM pesees_individuelles
      WHERE bande_id = $1 AND jour_bande = $2`,
    [bandeId, jour, poidsG]
  );
}

async function retirerPoids(bandeId, jour, rang) {
  const { rowCount } = await pool.query(
    "DELETE FROM pesees_individuelles WHERE bande_id = $1 AND jour_bande = $2 AND rang = $3",
    [bandeId, jour, rang]
  );
  return rowCount > 0;
}

/**
 * Valide la pesée : calcule la moyenne et l'enregistre.
 *
 * C'est cette ligne qui déclenche tout le reste — l'acte du programme
 * passe à « fait », et l'indice de conversion se recalcule à la lecture
 * suivante. On refuse en dessous du minimum : une moyenne sur douze
 * sujets ne dit rien d'une bande de cinq mille.
 */
async function validerPesee(bandeId, jour, effectif) {
  const etat = await etatPesee(bandeId, jour, effectif);

  if (etat.validee) {
    return { ok: false, raison: "deja_validee", etat };
  }
  if (etat.poids.length < etat.minimum) {
    return { ok: false, raison: "pas_assez", etat };
  }

  // La fourchette attendue ce jour-là, quand le programme en a une :
  // huit des nouveaux jours n'en ont pas encore.
  const { rows: acte } = await pool.query(
    `SELECT poids_min_g, poids_max_g
       FROM programme_actes_bande
      WHERE bande_id = $1 AND type = 'pesage' AND jour_debut = $2
      LIMIT 1`,
    [bandeId, jour]
  );

  const moyenne = etat.moyenneG;
  const bornes = acte[0];
  const dansFourchette =
    bornes && bornes.poids_min_g != null && bornes.poids_max_g != null
      ? moyenne >= Number(bornes.poids_min_g) && moyenne <= Number(bornes.poids_max_g)
      : null;

  await pool.query(
    `INSERT INTO pesages (bande_id, jour_bande, poids_g, dans_fourchette)
     VALUES ($1, $2, $3, $4)`,
    [bandeId, jour, moyenne, dansFourchette]
  );

  return {
    ok: true,
    moyenneG: moyenne,
    pesesCount: etat.poids.length,
    dansFourchette,
  };
}

module.exports = {
  echantillonAttendu,
  etatPesee,
  ajouterPoids,
  retirerPoids,
  validerPesee,
};
