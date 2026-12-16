/**
 * L'indice de conversion alimentaire — guide Mengué, 3 déc. 2026.
 *
 *   ICA = aliment consommé (kg) ÷ gain de poids vif (kg)
 *
 * Le gain se calcule sur les sujets ENCORE VIVANTS, parce que c'est
 * d'eux qu'on a pesé la moyenne :
 *
 *   gain = effectif vivant × (poids moyen actuel − poids à la réception)
 *
 * Plus l'ICA est bas, mieux la bande transforme ce qu'elle mange. Un
 * ICA n'a de sens qu'avec son âge et sa souche : à J7 un Ross 308 vise
 * 0,780, un Cobb 500 0,891.
 *
 * TOUT EST REGROUPÉ ICI pour que la formule reste la même partout — le
 * guide insiste : « conserver la même méthode de calcul dans toute la
 * plateforme ». Le jour où elle change, elle change à un seul endroit.
 */

// Marges de couleur autour de la cible. Convention interne SEDAP'Tech,
// pas une norme du sélectionneur : c'est écrit noir sur blanc dans les
// deux référentiels.
const MARGE_VERTE = 0.05;
const MARGE_ORANGE = 0.1;

/**
 * PAS DE POIDS À LA RÉCEPTION, PAS D'ICA — tranché par Mengué,
 * 3 déc. 2026.
 *
 * Le gain se mesure à partir du poids d'arrivée : l'inventer fausserait
 * l'indice sans que personne ne s'en aperçoive. Une erreur de 10 g sur
 * 40 déplace l'ICA de plusieurs centièmes, soit l'écart entre « bande
 * conforme » et « bande préoccupante ». Mieux vaut donc ne rien
 * afficher et demander le poids.
 *
 * Le champ est obligatoire à l'ouverture d'une bande, des deux côtés :
 * seules les bandes ouvertes avant cette règle peuvent en manquer, et
 * SEDAP peut le renseigner en corrigeant la bande.
 */

/**
 * La souche de la bande ramenée à celle du référentiel.
 *
 * Le champ est saisi à la main et la liste de l'application propose
 * « Ross » quand le référentiel dit « Ross 308 » : on reconnaît donc la
 * racine, pas la chaîne exacte.
 *
 * Hubbard, « Autre » et une souche vide retombent sur Cobb 500 (choix
 * de Mengué) : c'est la souche la plus répandue dans les fermes suivies,
 * et un objectif approché vaut mieux que pas d'objectif du tout. Le
 * second élément du retour dit si le référentiel a été choisi par
 * défaut, pour que l'écran puisse le signaler au lieu de laisser croire
 * à une correspondance exacte.
 */
const SOUCHE_PAR_DEFAUT = "cobb500";

function soucheReferentiel(souche) {
  const n = String(souche ?? "").toLowerCase().replace(/[\s-]/g, "");
  if (n.includes("ross")) return { referentiel: "ross308", parDefaut: false };
  if (n.includes("cobb")) return { referentiel: "cobb500", parDefaut: false };
  return { referentiel: SOUCHE_PAR_DEFAUT, parDefaut: true };
}

/**
 * L'ICA d'une pesée, ou null quand il ne veut rien dire.
 *
 * Un gain nul ou négatif — poids moyen sous le poids d'arrivée, aucun
 * sujet vivant — ne donne pas un ICA « infini » mais pas d'ICA du tout.
 */
function calculerIca({ alimentKg, effectifVivant, poidsMoyenG, poidsInitialG }) {
  if (!(alimentKg > 0) || !(effectifVivant > 0)) return null;
  const gainKg = (effectifVivant * (poidsMoyenG - poidsInitialG)) / 1000;
  if (!(gainKg > 0)) return null;
  return alimentKg / gainKg;
}

/**
 * Le statut d'un ICA face à sa cible : "vert", "orange" ou "rouge".
 *
 * Sans cible — souche inconnue — il n'y a pas de statut, et surtout pas
 * de couleur : une pastille verte posée au hasard ferait croire à une
 * bande saine.
 */
function statutIca(ica, cible) {
  if (ica == null || cible == null) return null;
  if (ica <= cible + MARGE_VERTE) return "vert";
  if (ica <= cible + MARGE_ORANGE) return "orange";
  return "rouge";
}

/**
 * Le conseil qui accompagne le statut.
 *
 * Volontairement sans diagnostic : le guide demande de ne jamais
 * conclure sur le seul ICA, et de renvoyer vers les vérifications.
 */
// « IC » et non « ICA » : c'est le sigle que Mengué emploie sur le
// terrain (9 déc. 2026). Les noms techniques du code gardent « ica »,
// qu'il n'y avait aucune raison de renommer partout.
const CONSEIL = {
  vert: "L'IC est dans la marge attendue pour cet âge. Vérifiez que le poids moyen suit aussi l'objectif.",
  orange:
    "L'IC dépasse légèrement l'objectif. Regardez le poids moyen, la qualité de l'aliment et l'accès à l'eau.",
  rouge:
    "L'IC est nettement au-dessus de l'objectif. Vérifiez le poids moyen, l'aliment, l'accès à l'eau et aux mangeoires, la température, la ventilation et l'état sanitaire.",
};

// La même recommandation, en une ligne, pour une notification : le
// téléphone n'affiche que trois ou quatre lignes, et une alerte tronquée
// au milieu d'une phrase ne sert personne (demande Mengué, 16 déc. 2026
// — « surtout quand c'est pas bon »). Les vérifications sont celles du
// conseil complet, dans le même ordre, sans rien y ajouter.
const CONSEIL_COURT = {
  vert: null,
  orange: "À vérifier : le poids moyen, la qualité de l'aliment et l'accès à l'eau.",
  rouge:
    "À vérifier : l'aliment, l'accès à l'eau et aux mangeoires, la température, la ventilation et l'état sanitaire.",
};

module.exports = {
  MARGE_VERTE,
  MARGE_ORANGE,
  SOUCHE_PAR_DEFAUT,
  soucheReferentiel,
  calculerIca,
  statutIca,
  CONSEIL,
  CONSEIL_COURT,
};
