// Catalogue de stock d'un poulailler neuf — reproduit lib/stockMock.js du
// front ouvrier, pour que les deux restent cohérents.
//
// Vivait dans authController.js, parce que c'était la pré-inscription qui
// créait le poulailler. C'est désormais l'admin qui le fait : le catalogue
// sort donc du contrôleur d'authentification.
//
// Toutes les quantités démarrent à 0 : c'est la réception (Stock → Recevoir)
// qui les remplit.
const CATALOGUE_STOCK_INITIAL = [
  { produitId: "aliment", varianteId: "demarrage", nom: "Démarrage", unite: "kg" },
  { produitId: "aliment", varianteId: "croissance", nom: "Croissance", unite: "kg" },
  { produitId: "aliment", varianteId: "finition", nom: "Finition", unite: "kg" },
  { produitId: "gaz", varianteId: "6kg", nom: "Bouteille 6 kg", unite: "bouteilles" },
  { produitId: "gaz", varianteId: "9kg", nom: "Bouteille 9 kg", unite: "bouteilles" },
  { produitId: "litiere", varianteId: "balle_riz", nom: "Balle de riz", unite: "sacs" },
  { produitId: "litiere", varianteId: "copeaux", nom: "Copeaux de bois", unite: "sacs" },
  { produitId: "litiere", varianteId: "coque_arachide", nom: "Coque d'arachide", unite: "sacs" },
  { produitId: "vitamines", varianteId: "pot", nom: "Pot 1 kg", unite: "unités" },
  { produitId: "vitamines", varianteId: "sachet", nom: "Sachet 100 g", unite: "unités" },
  { produitId: "antistress", varianteId: "pot", nom: "Pot 1 kg", unite: "unités" },
  { produitId: "antistress", varianteId: "sachet", nom: "Sachet 100 g", unite: "unités" },
  // L'anticoccidien (Mengué, 29 nov. 2026) : pot d'un kilo ou sachet de
  // 100 g, comme les vitamines et l'antistress. Les deux noms existant
  // aussi sous ces familles, le panneau du propriétaire les préfixe de
  // leur famille — c'est à cela que sert nomStockAffiche.
  { produitId: "anticoccidien", varianteId: "pot", nom: "Pot 1 kg", unite: "unités" },
  { produitId: "anticoccidien", varianteId: "sachet", nom: "Sachet 100 g", unite: "unités" },
  { produitId: "vaccin", varianteId: "gumboro_l", nom: "Gumboro L", unite: "doses" },
  { produitId: "vaccin", varianteId: "h120", nom: "H120", unite: "doses" },
  { produitId: "vaccin", varianteId: "gumboro_ibdl", nom: "Gumboro IBDL", unite: "doses" },
  { produitId: "vaccin", varianteId: "lasota", nom: "Lasota", unite: "doses" },
  // Désinfectants — demande Mengué, 28 nov. 2026. Ils étaient saisis en
  // « autre produit », donc sans photo, sans unité fixe et sans
  // regroupement : impossible de savoir ce qu'il restait de chaux d'une
  // ferme à l'autre.
  // Détergent et javel s'achètent en plusieurs formats que rien ne
  // permet d'additionner — une bouteille, un sachet et un kilo de poudre
  // pesée au marché (Mengué, 29 nov. 2026). Un format = une ligne, donc
  // un prix qui a un sens.
  { produitId: "desinfectant", varianteId: "detergent", nom: "Détergent liquide, grand modèle", unite: "bouteilles" },
  { produitId: "desinfectant", varianteId: "detergent_pm", nom: "Détergent liquide, petit modèle", unite: "bouteilles" },
  { produitId: "desinfectant", varianteId: "detergent_sachet_liquide", nom: "Détergent liquide, sachet", unite: "sachets" },
  { produitId: "desinfectant", varianteId: "detergent_sachet_poudre", nom: "Détergent en poudre, sachet", unite: "sachets" },
  { produitId: "desinfectant", varianteId: "detergent_pesage", nom: "Détergent en poudre, au kilo", unite: "kg" },
  { produitId: "desinfectant", varianteId: "javel", nom: "Eau de javel liquide, grand modèle", unite: "bouteilles" },
  { produitId: "desinfectant", varianteId: "javel_pm", nom: "Eau de javel liquide, petit modèle", unite: "bouteilles" },
  { produitId: "desinfectant", varianteId: "javel_sachet", nom: "Eau de javel, sachet", unite: "sachets" },
  { produitId: "desinfectant", varianteId: "javel_grain", nom: "Eau de javel en grains, au kilo", unite: "kg" },
  { produitId: "desinfectant", varianteId: "chaux_vrac", nom: "Chaux vive en vrac", unite: "kg" },
  // Pas de poids dans le nom : un seau peut faire 5, 10 ou 20 kg, et
  // l'afficher laissait croire à un gramage imposé (Ndeye, 1er déc.
  // 2026). Qui veut suivre des kilos a la ligne « en vrac ».
  { produitId: "desinfectant", varianteId: "chaux_seau", nom: "Chaux vive en seau", unite: "seaux" },
  { produitId: "desinfectant", varianteId: "virunet_pot", nom: "Virunet pot 1 kg", unite: "unités" },
  { produitId: "desinfectant", varianteId: "virunet_sachet", nom: "Virunet sachet 50 g", unite: "unités" },
  { produitId: "desinfectant", varianteId: "autre", nom: "Autre désinfectant", unite: "unités" },
];

// Crée les lignes manquantes seulement : rejouable sans risque sur un
// poulailler qui a déjà son stock (la contrainte UNIQUE de stock_produits
// écarte les doublons, et aucune quantité existante n'est touchée).
async function creerStockInitial(client, poulaillerId) {
  for (const p of CATALOGUE_STOCK_INITIAL) {
    await client.query(
      `INSERT INTO stock_produits (poulailler_id, produit_id, variante_id, nom, unite, quantite)
       VALUES ($1, $2, $3, $4, $5, 0)
       ON CONFLICT (poulailler_id, produit_id, variante_id) DO NOTHING`,
      [poulaillerId, p.produitId, p.varianteId, p.nom, p.unite]
    );
  }
}

module.exports = { CATALOGUE_STOCK_INITIAL, creerStockInitial };
