// Calculs financiers — sections IX à XI du cahier des charges.
//
// Côté serveur, comme les seuils d'alerte : le bilan d'une bande doit donner
// le même chiffre partout, et le propriétaire prend des décisions dessus.

const MOIS = [
  "Janvier", "Février", "Mars", "Avril", "Mai", "Juin",
  "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre",
];

// Un ouvrier pèse sur un mois s'il était en poste ce mois-là ET si son
// salaire a été fixé. Un compte créé par SEDAP sans montant ne coûte rien :
// le compter à zéro ou l'ignorer revient au même, mais l'ignorer rend le
// détail mensuel lisible.
function enPoste(personne, annee, mois) {
  if (!personne.salaire) return false;

  const debut = new Date(personne.prise_fonction);
  const commence =
    debut.getFullYear() < annee ||
    (debut.getFullYear() === annee && debut.getMonth() <= mois);
  if (!commence) return false;

  if (!personne.fin_fonction) return true;

  const fin = new Date(personne.fin_fonction);
  return (
    fin.getFullYear() > annee ||
    (fin.getFullYear() === annee && fin.getMonth() >= mois)
  );
}

function totalSalaires(personnel) {
  return personnel.reduce((t, p) => t + Number(p.salaire ?? 0), 0);
}

// Un frais se rattache au mois de sa date, pas au mois de sa saisie.
function fraisDuMois(frais, annee, mois) {
  return frais.filter((f) => {
    const d = new Date(f.date_depense);
    return d.getFullYear() === annee && d.getMonth() === mois;
  });
}

function totalFrais(frais) {
  return frais.reduce((t, f) => t + Number(f.montant), 0);
}

// Charges mois par mois, de janvier au mois demandé.
function chargesParMois(personnel, frais, annee, jusquAuMois) {
  return MOIS.slice(0, jusquAuMois + 1).map((nom, mois) => {
    const salaires = personnel
      .filter((p) => enPoste(p, annee, mois))
      .reduce((t, p) => t + Number(p.salaire), 0);

    const autres = totalFrais(fraisDuMois(frais, annee, mois));

    return { mois: mois + 1, nom, salaires, autres, total: salaires + autres };
  });
}

// bénéfice_net_réel = bénéfices bruts des bandes − salaires − autres charges
function resumeAnnuel({ bandes, personnel, frais, annee, jusquAuMois }) {
  // On repart du bénéfice AVANT les charges de la ferme, puis on retire
  // les salaires et les frais réellement payés sur l'année. Sinon les
  // salaires seraient comptés deux fois : une fois répartis sur chaque
  // bande par `charges_bandes`, une fois en entier ici.
  const beneficesBruts = bandes.reduce(
    (t, b) => t + Number(b.benefice_net) + Number(b.total_charges_ferme ?? 0),
    0
  );

  const mensuel = chargesParMois(personnel, frais, annee, jusquAuMois);
  const salaires = mensuel.reduce((t, m) => t + m.salaires, 0);
  const autresCharges = mensuel.reduce((t, m) => t + m.autres, 0);

  // Les deux totaux que l'accueil affiche sous le bénéfice (16 déc.
  // 2026). Les dépenses comprennent tout ce qui a été payé : les achats
  // de chaque bande, l'amortissement du bâtiment et du matériel — déjà
  // compris dans leur bénéfice —, puis les salaires et les frais de la
  // ferme, qui ne se rattachent à aucune bande.
  const recettes = bandes.reduce((t, b) => t + Number(b.total_recettes ?? 0), 0);
  const depensesDesBandes = bandes.reduce(
    (t, b) => t + Number(b.total_depenses ?? 0),
    0
  );
  const cloturees = bandes.filter((b) => b.statut === 'terminee').length;

  return {
    beneficesBruts,
    salaires,
    autresCharges,
    beneficeNetReel: beneficesBruts - salaires - autresCharges,
    recettes,
    depenses: depensesDesBandes + salaires + autresCharges,
    mensuel,
    nombreBandes: bandes.length,
    nombreCloturees: cloturees,
    nombreEnCours: bandes.length - cloturees,
  };
}

module.exports = {
  MOIS,
  enPoste,
  totalSalaires,
  fraisDuMois,
  totalFrais,
  chargesParMois,
  resumeAnnuel,
};
