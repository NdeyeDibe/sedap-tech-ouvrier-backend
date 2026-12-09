const { soucheReferentiel, calculerIca, statutIca, CONSEIL } = require("../utils/ica");

/**
 * L'indice de conversion d'une bande, pesée par pesée.
 *
 * UN SEUL ENDROIT POUR TROIS ÉCRANS. L'admin, le propriétaire et le
 * responsable affichent le même indice ; s'ils le calculaient chacun de
 * leur côté, ils finiraient par ne plus dire la même chose — et le guide
 * de Mengué demande explicitement « la même méthode de calcul dans toute
 * la plateforme ».
 *
 * CE QUI EST PRIS AU JOUR DE LA PESÉE, et non en fin de bande :
 * l'aliment distribué jusque-là, les morts et les vendus jusque-là.
 * Utiliser les totaux finaux donnerait un indice faux à chaque pesée
 * intermédiaire — d'autant plus faux qu'on remonte dans le temps.
 *
 * Sans poids à la réception, la liste revient vide : l'indice se mesure
 * à partir de ce poids, et l'inventer le fausserait sans que personne ne
 * s'en aperçoive (Mengué, 3 déc. 2026).
 */
async function icaDeLaBande(pool, bande) {
  // La fiche admin passe la bande elle-même, le bilan du propriétaire
  // passe une ligne de vue où la clé s'appelle bande_id : on accepte les
  // deux plutôt que d'imposer une forme aux appelants.
  const bandeId = bande.id ?? bande.bande_id;
  const souche = soucheReferentiel(bande.souche);
  const poidsInitialG =
    bande.poids_reception_g == null ? null : Number(bande.poids_reception_g);

  const base = {
    souche: bande.souche ?? null,
    referentiel: souche.referentiel,
    referentielParDefaut: souche.parDefaut,
    poidsInitialG,
    pesees: [],
  };

  if (poidsInitialG == null) return base;

  const [pesees, referentiel] = await Promise.all([
    pool.query(
      `SELECT pe.jour_bande AS jour,
              pe.poids_g,
              pe.date_saisie,
              pa.poids_min_g,
              pa.poids_max_g,
              (SELECT coalesce(sum(sa.sacs * 50 + sa.kg_supplementaires), 0)
                 FROM saisies_alimentation sa
                WHERE sa.bande_id = pe.bande_id
                  AND sa.date_saisie - b.date_debut::date + 1 <= pe.jour_bande) AS aliment_kg,
              (SELECT coalesce(sum(sm.mortalite), 0)
                 FROM saisies_mortalite sm
                WHERE sm.bande_id = pe.bande_id
                  AND sm.date_saisie - b.date_debut::date + 1 <= pe.jour_bande) AS morts,
              (SELECT coalesce(sum(v.quantite), 0)
                 FROM ventes v
                WHERE v.bande_id = pe.bande_id
                  AND v.date_vente::date - b.date_debut::date + 1 <= pe.jour_bande) AS vendus
         FROM pesages pe
         JOIN bandes b ON b.id = pe.bande_id
         LEFT JOIN programme_actes_bande pa
                ON pa.bande_id = pe.bande_id
               AND pa.type = 'pesage'
               AND pa.jour_debut = pe.jour_bande
        WHERE pe.bande_id = $1
        ORDER BY pe.jour_bande`,
      [bandeId]
    ),
    pool.query("SELECT jour, cible, estimation FROM referentiel_ica WHERE souche = $1", [
      souche.referentiel,
    ]),
  ]);

  const ciblesParJour = new Map(
    referentiel.rows.map((r) => [
      Number(r.jour),
      { cible: Number(r.cible), estimation: r.estimation === true },
    ])
  );
  const vivantsAuDepart =
    Number(bande.poussins_recus) - Number(bande.morts_a_larrivee ?? 0);

  let precedente = null;
  base.pesees = pesees.rows.map((p) => {
    const jour = Number(p.jour);
    const poidsG = Number(p.poids_g);
    const alimentKg = Number(p.aliment_kg);
    // Les sujets dont on a pesé la moyenne : ceux qui restent ce
    // jour-là, morts et vendus déduits.
    const effectifVivant = vivantsAuDepart - Number(p.morts) - Number(p.vendus);
    const reference = ciblesParJour.get(jour) ?? null;
    const ica = calculerIca({ alimentKg, effectifVivant, poidsMoyenG: poidsG, poidsInitialG });
    const statut = statutIca(ica, reference?.cible ?? null);
    const ligne = {
      jour,
      date: p.date_saisie,
      poidsG,
      poidsMinG: p.poids_min_g == null ? null : Number(p.poids_min_g),
      poidsMaxG: p.poids_max_g == null ? null : Number(p.poids_max_g),
      alimentKg,
      effectifVivant,
      ica,
      cible: reference?.cible ?? null,
      cibleEstimee: reference?.estimation ?? false,
      statut,
      conseil: statut ? CONSEIL[statut] : null,
      // L'écart avec la pesée précédente : un indice qui se dégrade d'une
      // pesée à l'autre se voit mieux que sa valeur absolue.
      evolution: precedente?.ica != null && ica != null ? ica - precedente.ica : null,
    };
    precedente = ligne;
    return ligne;
  });

  return base;
}

/**
 * Le DERNIER indice connu d'une bande, ou null.
 *
 * Les écrans de résumé — bandeau de la fiche admin, bandeau du
 * propriétaire, tableau de bord du responsable — n'ont pas besoin de
 * l'historique des pesées : ils affichent un chiffre et sa couleur. Ils
 * passent donc par ici plutôt que de recevoir toute la liste et d'en
 * garder la dernière ligne, chacun à sa façon.
 *
 * `absence` dit POURQUOI il n'y a pas de chiffre, pour que l'écran
 * écrive la bonne phrase au lieu d'un tiret muet :
 *   "poids"   — poids des poussins à l'arrivée non renseigné
 *   "pesee"   — aucune pesée enregistrée pour l'instant
 *   "aliment" — des pesées, mais aucun aliment saisi : l'indice divise
 *               une quantité d'aliment, il n'y a rien à diviser
 *   "gain"    — le poids moyen n'a pas encore dépassé celui de l'arrivée
 *
 * Ces quatre cas se ressemblent à l'écran et ne se corrigent pas du tout
 * pareil : dire « aucune pesée » à qui vient d'en saisir une l'enverrait
 * chercher au mauvais endroit.
 */
async function dernierIcDeLaBande(pool, bande) {
  const complet = await icaDeLaBande(pool, bande);
  const derniere = [...complet.pesees].reverse().find((p) => p.ica != null);
  if (!derniere) {
    const sansIndice =
      complet.poidsInitialG == null
        ? "poids"
        : complet.pesees.length === 0
          ? "pesee"
          : complet.pesees.every((p) => !(p.alimentKg > 0))
            ? "aliment"
            : "gain";
    return { ic: null, absence: sansIndice };
  }
  return {
    ic: derniere.ica,
    cible: derniere.cible,
    statut: derniere.statut,
    jour: derniere.jour,
    referentielParDefaut: complet.referentielParDefaut,
    absence: null,
  };
}

module.exports = { icaDeLaBande, dernierIcDeLaBande };
