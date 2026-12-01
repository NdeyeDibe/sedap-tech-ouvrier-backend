const { CATALOGUE_STOCK_INITIAL } = require("./stockInitial");

/**
 * Les noms de conditionnement qui existent sous PLUSIEURS familles.
 *
 * Dans le catalogue, « Pot 1 kg » et « Sachet 100 g » sont à la fois des
 * vitamines et de l'antistress. Affichés seuls — et le panneau Stock du
 * propriétaire les affichait seuls — deux lignes « Sachet 100 g » se
 * suivaient sans que personne puisse dire laquelle était laquelle
 * (signalé par Mengué, 29 nov. 2026).
 *
 * Calculé depuis le catalogue plutôt qu'écrit en dur : le jour où SEDAP
 * ajoute un « Pot 1 kg » sous une troisième famille, ou renomme une
 * variante, la règle suit toute seule.
 */
const NOMS_AMBIGUS = new Set(
  Object.entries(
    CATALOGUE_STOCK_INITIAL.reduce((parNom, p) => {
      (parNom[p.nom] ??= new Set()).add(p.produitId);
      return parNom;
    }, {})
  )
    .filter(([, familles]) => familles.size > 1)
    .map(([nom]) => nom)
);

const LIBELLE_FAMILLE = {
  aliment: "Aliment",
  gaz: "Gaz",
  litiere: "Litière",
  vitamines: "Vitamines",
  antistress: "Antistress",
  anticoccidien: "Anticoccidien",
  vaccin: "Vaccin",
  desinfectant: "Désinfectant",
};

/**
 * Le nom d'une ligne de stock tel qu'il doit se lire hors de son groupe.
 *
 * La famille n'est ajoutée que lorsqu'elle est nécessaire : « Croissance »
 * ou « Balle de riz » se suffisent, et les préfixer de « Aliment · » ou
 * « Litière · » ne ferait qu'allonger une ligne déjà serrée sur un
 * téléphone.
 */
function nomStockAffiche(produitId, nom) {
  if (!nom) return nom;
  if (!NOMS_AMBIGUS.has(nom)) return nom;
  const famille = LIBELLE_FAMILLE[produitId] ?? produitId;
  return `${famille} · ${nom}`;
}

// L'unité d'un « autre produit », telle qu'elle doit s'écrire. Stockée en
// code pour rester stable, lue en toutes lettres partout ailleurs — la
// même table que celle de la vue receptions_ferme, pour que l'écran du
// responsable et celui du propriétaire disent le même mot.
const UNITES_AUTRE_LISIBLES = {
  ml: "ml",
  l: "L",
  kg: "kg",
  g: "g",
  sachet: "sachets",
  unite: "unités",
};

function uniteAutreLisible(unite) {
  return UNITES_AUTRE_LISIBLES[unite] ?? null;
}

// Les mesures prennent une contenance, les contenants n'en prennent pas.
const UNITES_MESURE = new Set(["ml", "l", "kg", "g"]);

/**
 * Ce qui s'écrit après la quantité.
 *
 * « 3 × 500 ml » quand on connaît la contenance, « 3 sachets » sinon. Le
 * « × » n'est pas décoratif : il dit que la quantité compte des
 * contenants et non des millilitres, ce qui était toute la confusion.
 */
function formatAutreLisible(unite, contenance) {
  const lisible = UNITES_AUTRE_LISIBLES[unite];
  if (!lisible) return null;
  if (contenance === null || contenance === undefined || !UNITES_MESURE.has(unite)) {
    return lisible;
  }
  const n = Number(contenance);
  const nombre = Number.isInteger(n) ? String(n) : String(n).replace(/\.?0+$/, "");
  return `× ${nombre} ${UNITES_AUTRE_LISIBLES[unite]}`;
}

module.exports = {
  NOMS_AMBIGUS,
  LIBELLE_FAMILLE,
  nomStockAffiche,
  UNITES_AUTRE_LISIBLES,
  UNITES_MESURE,
  uniteAutreLisible,
  formatAutreLisible,
};
