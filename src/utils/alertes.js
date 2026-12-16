// Seuils d'alerte — section VIII du cahier des charges.
//
// Ces règles vivaient côté front. Elles remontent ici parce que trois
// interfaces les consultent : si chacune les recalculait, rien ne garantirait
// qu'un même poulailler soit « urgent » partout au même moment.

const { seuilsActuels } = require("../services/seuils");

const NIVEAU = { OK: "ok", SURVEILLER: "surveiller", URGENT: "urgent" };

const GRAVITE = [NIVEAU.OK, NIVEAU.SURVEILLER, NIVEAU.URGENT];

function niveauLePlusGrave(niveaux) {
  return niveaux.reduce(
    (pire, n) => (GRAVITE.indexOf(n) > GRAVITE.indexOf(pire) ? n : pire),
    NIVEAU.OK
  );
}

// Un sac d'aliment pèse 50 kg. Les saisies de l'ouvrier mêlent des sacs et
// des kilos d'appoint ; l'alerte raisonne en kilos, d'où la conversion.
// À déplacer en paramètre si un fournisseur livre d'autres formats.
const KG_PAR_SAC = 50;

function kgDistribues({ sacs, kg_supplementaires }) {
  return Number(sacs || 0) * KG_PAR_SAC + Number(kg_supplementaires || 0);
}

function alerteMortalite({
  mortsDuJour,
  sujetsVivants,
  ageJours,
  mortsJoursPrecedents = [],
  etatOuvrier = "bien",
}) {
  if (!sujetsVivants) return NIVEAU.OK;

  const seuils = seuilsActuels();
  const taux = (mortsDuJour / sujetsVivants) * 100;

  if (etatOuvrier === "urgent") return NIVEAU.URGENT;
  if (taux > seuils.mortalite_taux_urgent) return NIVEAU.URGENT;

  // « Hausse continue » se règle en nombre de SAISIES : 4 saisies, c'est
  // aujourd'hui plus les trois jours précédents, donc trois hausses de
  // suite. D'où le −1.
  if (enHausseDepuis(mortsDuJour, mortsJoursPrecedents, seuils.mortalite_hausse_continue - 1)) {
    return NIVEAU.URGENT;
  }

  // État « Anormal » déclaré par l'ouvrier : à surveiller, même quand les
  // chiffres restent sous les seuils — c'est lui qui voit les sujets.
  // (Cahier ouvrier V.2, repris par les cahiers propriétaire et admin.)
  if (etatOuvrier === "anormal") return NIVEAU.SURVEILLER;

  const veille = mortsJoursPrecedents[0];
  if (veille != null && veille > 0 && mortsDuJour >= veille * seuils.mortalite_facteur_veille) {
    return NIVEAU.SURVEILLER;
  }

  if (
    ageJours > seuils.mortalite_age_seuil_orange &&
    taux > seuils.mortalite_taux_surveiller
  ) {
    return NIVEAU.SURVEILLER;
  }

  return NIVEAU.OK;
}

// N hausses consécutives, en partant d'aujourd'hui vers le passé. Une
// journée manquante interrompt la série : on ne sait pas ce qui s'y est
// passé, et la supposer en hausse déclencherait une urgence sur un trou.
function enHausseDepuis(mortsDuJour, precedents, hausses) {
  if (hausses < 1) return false;

  let courant = mortsDuJour;
  for (let i = 0; i < hausses; i += 1) {
    const precedent = precedents[i];
    if (precedent == null || courant <= precedent) return false;
    courant = precedent;
  }
  return true;
}

// ratio = stock restant (kg) / quantité distribuée la veille (kg)
function alerteAliment({ stockRestantKg, distribueVeilleKg }) {
  if (!distribueVeilleKg) return NIVEAU.OK;

  const seuils = seuilsActuels();
  const ratio = stockRestantKg / distribueVeilleKg;
  if (ratio <= seuils.aliment_autonomie_urgent) return NIVEAU.URGENT;
  if (ratio <= seuils.aliment_autonomie_surveiller) return NIVEAU.SURVEILLER;
  return NIVEAU.OK;
}

function joursAutonomie({ stockRestantKg, distribueVeilleKg }) {
  if (!distribueVeilleKg) return null;
  return Math.floor(stockRestantKg / distribueVeilleKg);
}

// Vaccin prévu et non confirmé à la date prévue. Aucune alerte si le vaccin
// a été administré à temps, ni si sa date n'est pas encore arrivée.
function alerteVaccination({ datePrevue, confirme, aujourdhui = new Date() }) {
  if (confirme) return NIVEAU.OK;
  return new Date(datePrevue) <= aujourdhui ? NIVEAU.URGENT : NIVEAU.OK;
}

// Le message dit ce qui a déclenché l'alerte. Sans ça, un état « Anormal »
// signalé avec zéro mort s'afficherait « Mortalité au dessus du seuil ».
function messageMortalite({ etatOuvrier }, niveau) {
  if (etatOuvrier === "urgent") return "État urgent signalé par l'ouvrier";
  if (etatOuvrier === "anormal" && niveau === NIVEAU.SURVEILLER) {
    return "État anormal signalé par l'ouvrier";
  }
  return "Mortalité au dessus du seuil";
}

// Libellés des trois saisies quotidiennes, dans l'ordre du parcours ouvrier.
const SAISIES_QUOTIDIENNES = {
  mortalite: "mortalité",
  sante: "santé",
  alimentation: "aliments",
};

// Délai laissé au propriétaire pour chiffrer ce qu'il a payé ou ramassé.
const JOURS_A_CHIFFRER_URGENT = 3;

// Ce qu'il reste à chiffrer sur une bande, ou null s'il ne manque rien.
function aChiffrerBande(bande, maintenant = new Date()) {
  const elements = [];
  const stock = (bande.receptionsSansPrix || 0) - (bande.poussinsSansPrix ? 1 : 0);

  if (bande.poussinsSansPrix) elements.push("poussins");
  if (stock > 0) elements.push(`${stock} réception${stock > 1 ? "s" : ""} de stock`);
  if (bande.sujetsSansPrix > 0) elements.push(`${bande.sujetsSansPrix} sujets ramassés`);
  if (elements.length === 0) return null;

  const depuis = bande.aChiffrerDepuis ? new Date(bande.aChiffrerDepuis) : maintenant;
  const jours = Math.floor((maintenant - depuis) / 86400000);
  return { elements, jours };
}

// Les nombres comme on les lit au Sénégal : 1 250, 190 000.
const nombre = (n) => Math.round(n).toLocaleString("fr-FR");
// Un indice s'écrit avec deux décimales et une virgule : 1,65.
const indice = (n) => n.toFixed(2).replace(".", ",");

// Un montant qu'on annonce comme un ordre de grandeur, pas comme une
// facture : on arrondit au millier dès qu'on dépasse 10 000 F.
function montant(fcfa) {
  const arrondi = fcfa >= 10000 ? Math.round(fcfa / 1000) * 1000 : Math.round(fcfa / 100) * 100;
  return `${nombre(arrondi)} F`;
}

// Alertes actives d'une bande, de la plus grave à la plus calme.
//
// Chaque alerte porte une « cle » stable : c'est elle qui permet de ne
// notifier qu'une fois la même alerte, au lieu de la renvoyer à chaque
// passage de la surveillance automatique.
function alertesBande(bande) {
  const alertes = [];

  const mortalite = alerteMortalite(bande);
  if (mortalite !== NIVEAU.OK) {
    alertes.push({
      type: "mortalite",
      cle: "jour",
      niveau: mortalite,
      titre: "Mortalité",
      message: messageMortalite(bande, mortalite),
    });
  }

  const aliment = alerteAliment(bande);
  if (aliment !== NIVEAU.OK) {
    alertes.push({
      type: "aliment",
      cle: "stock",
      niveau: aliment,
      titre: "Stock aliment",
      message: `Aliment : moins de ${joursAutonomie(bande) + 1} jours d'autonomie`,
    });
  }

  if (bande.prochainVaccin) {
    const vaccination = alerteVaccination(bande.prochainVaccin);
    if (vaccination !== NIVEAU.OK) {
      alertes.push({
        type: "vaccination",
        cle: bande.prochainVaccin.nom,
        niveau: vaccination,
        titre: "Vaccination",
        message: `${bande.prochainVaccin.nom} non confirmé à J${bande.prochainVaccin.jour}`,
      });
    }
  }

  // CE QUE L'ÉCART COÛTE (Mengué et les partenaires, 10 déc. 2026).
  //
  // Les alertes disaient ce qui s'était passé, jamais ce que ça coûtait :
  // « pas de valeur ajoutée » pour un propriétaire, qui n'a pas à relancer
  // un responsable — c'est le métier de SEDAP — mais qui a tout à savoir
  // si sa bande va lui rapporter moins que prévu.
  //
  // La clé porte le jour de la pesée : l'alerte se renouvelle à chaque
  // pesage, au lieu de revenir à l'identique tous les matins jusqu'à ce
  // que plus personne ne la lise.
  if (bande.croissance) {
    const c = bande.croissance;
    const fourchette = c.poidsMaxG ? `${nombre(c.poidsMinG)} à ${nombre(c.poidsMaxG)} g` : `${nombre(c.poidsMinG)} g`;
    const rattrapage =
      c.cout !== null
        ? ` Rattraper ce retard demande ≈ ${nombre(c.alimentKg)} kg d'aliment, soit ≈ ${montant(c.cout)}.`
        : c.alimentKg !== null
          ? ` Rattraper ce retard demande ≈ ${nombre(c.alimentKg)} kg d'aliment.`
          : "";
    alertes.push({
      type: "croissance",
      cle: `J${c.jour}`,
      niveau: NIVEAU.URGENT,
      titre: "Croissance en retard",
      message:
        `${nombre(c.poidsG)} g au jour ${c.jour}, attendu ${fourchette}. ` +
        `Il manque ${nombre(c.manqueG)} g par sujet.${rattrapage} ` +
        `À vérifier : la quantité distribuée, l'accès aux mangeoires et l'état sanitaire.`,
      depuis: c.date,
    });
  }

  if (bande.conversion) {
    const k = bande.conversion;
    const ecart = k.ic - k.cible;
    const surcout =
      k.cout !== null
        ? ` ≈ ${nombre(k.surcoutKg)} kg d'aliment de plus que nécessaire, soit ≈ ${montant(k.cout)}.`
        : ` ≈ ${nombre(k.surcoutKg)} kg d'aliment de plus que nécessaire.`;
    alertes.push({
      type: "conversion",
      cle: `J${k.jour}`,
      niveau: k.statut === "rouge" ? NIVEAU.URGENT : NIVEAU.SURVEILLER,
      titre: "Trop d'aliment par kilo",
      message:
        `Indice ${indice(k.ic)} au jour ${k.jour}, objectif ${indice(k.cible)}` +
        `${k.estimation ? " (objectif estimé)" : ""}. ` +
        `Chaque kilo de poulet coûte ${indice(ecart)} kg d'aliment de plus.${surcout}` +
        `${k.conseil ? ` ${k.conseil}` : ""}`,
      depuis: k.date,
    });
  }

  // Pesage oublié : à surveiller, pas urgent — il ne met pas les sujets en
  // danger, mais sans lui on ne sait plus si la croissance suit.
  if (bande.pesageManque) {
    alertes.push({
      type: "pesage",
      cle: `J${bande.pesageManque.jour}`,
      niveau: NIVEAU.SURVEILLER,
      titre: "Pesage",
      message: `Pesage de J${bande.pesageManque.jour} non fait`,
    });
  }

  // Prix que seul le propriétaire connaît : poussins et réceptions qu'il a
  // payés (l'ouvrier n'a déclaré que la quantité), sujets partis en
  // ramassage pas encore détaillés. Sans eux, le bilan est faux.
  // Orange dès qu'un prix manque ; rouge quand le plus ancien attend depuis
  // JOURS_A_CHIFFRER_URGENT jours (retour Ndeye : « forcer le propriétaire
  // à renseigner »).
  const aChiffrer = aChiffrerBande(bande);
  if (aChiffrer) {
    const urgent = aChiffrer.jours >= JOURS_A_CHIFFRER_URGENT;
    alertes.push({
      type: "reception",
      cle: "prix",
      niveau: urgent ? NIVEAU.URGENT : NIVEAU.SURVEILLER,
      titre: "À chiffrer",
      message:
        `Sans prix : ${aChiffrer.elements.join(", ")}` +
        (urgent ? ` — depuis ${aChiffrer.jours} jours` : ""),
      // Où le propriétaire doit aller pour régler ça. Sans cette précision,
      // l'alerte le déposait sur le poulailler et il devait retrouver seul
      // le bon écran (retour Mengué, sept. 2026). Les poussins et le stock
      // se chiffrent au même endroit ; les ramassages ont le leur.
      cible: bande.receptionsSansPrix > 0 ? "receptions" : "ramassages",
    });
  }

  // Saisie du jour incomplète passé l'heure limite (18h).
  if (bande.saisiesManquantes?.length) {
    const manquantes = bande.saisiesManquantes.map((s) => SAISIES_QUOTIDIENNES[s]);
    alertes.push({
      type: "saisie",
      cle: "jour",
      niveau: NIVEAU.SURVEILLER,
      titre: "Saisie du jour",
      message: `Saisie non faite : ${manquantes.join(", ")}`,
    });
  }

  return alertes.sort(
    (a, b) => GRAVITE.indexOf(b.niveau) - GRAVITE.indexOf(a.niveau)
  );
}

function statutBande(bande) {
  return niveauLePlusGrave(alertesBande(bande).map((a) => a.niveau));
}

module.exports = {
  NIVEAU,
  JOURS_A_CHIFFRER_URGENT,
  aChiffrerBande,
  KG_PAR_SAC,
  kgDistribues,
  niveauLePlusGrave,
  alerteMortalite,
  alerteAliment,
  alerteVaccination,
  joursAutonomie,
  alertesBande,
  statutBande,
};
