const express = require("express");
const {
  salairesDeLaFerme,
  unOuvrier,
  enregistrerPaiement,
  supprimerPaiement,
} = require("../controllers/proprietaireSalairesController");
const {
  chargesDeLaFerme,
  ajouterInvestissement,
  modifierInvestissement,
  supprimerInvestissement,
  ajouterLocation,
  modifierLocation,
  supprimerLocation,
  reglerBandesParAn,
} = require("../controllers/proprietaireChargesFermeController");
const router = express.Router();
const {
  tableauDeBord,
  detailPoulailler,
  historiqueSaisies,
  photosMortalite,
  listeAlertes,
} = require("../controllers/proprietaireController");
const {
  bandesDeLaFerme,
  uneBande,
  financesDuMois,
  poulaillersBilans,
  historiqueBandes,
  detailBilan,
  chargesMensuelles,
  resumeAnnuelFerme,
} = require("../controllers/proprietaireFinancesController");
const {
  registreVentes,
  enregistrerVente,
  detaillerLot,
  supprimerVente,
  supprimerDetail,
} = require("../controllers/proprietaireVentesController");
const {
  ajouterOuvrier,
  modifierOuvrier,
  retirerOuvrier,
  ajouterFrais,
  supprimerFrais,
  modifierProfil,
} = require("../controllers/proprietaireGestionController");
const {
  registreReceptions,
  renseignerPrix,
  nommerProduit,
  receptionsAChiffrer,
} = require("../controllers/proprietaireReceptionsController");
const {
  clePublique,
  abonner,
  desabonner,
  tester,
} = require("../controllers/proprietairePushController");
const { verifierToken, exigerRole } = require("../middleware/auth");

// Toutes les routes de ce fichier sont réservées au propriétaire connecté,
// et ne renvoient que les données de SA ferme.
router.use(verifierToken, exigerRole("proprietaire"));

router.get("/tableau-de-bord", tableauDeBord);
router.get("/poulaillers/:poulaillerId", detailPoulailler);

router.get("/bandes/:bandeId/saisies", historiqueSaisies);
router.get("/bandes/:bandeId/saisies/:date/photos", photosMortalite);

router.get("/alertes", listeAlertes);

// Finances
// Toutes les bandes de la ferme, à plat : l'onglet Bandes.
router.get("/finances/mois", financesDuMois);
router.get("/bandes", bandesDeLaFerme);
router.get("/bandes/:bandeId", uneBande);

router.get("/finances/poulaillers", poulaillersBilans);
router.get("/finances/poulaillers/:poulaillerId/bandes", historiqueBandes);
router.get("/finances/bilans/:bandeId", detailBilan);
router.get("/finances/charges", chargesMensuelles);

// Salaires & main d'œuvre : ce que l'ouvrier coûte, et ce qui lui a été
// versé — deux questions que l'écran 6 du canevas sépare.
router.get("/salaires", salairesDeLaFerme);
router.get("/salaires/:personnelId", unOuvrier);
router.post("/salaires/:personnelId/paiements", enregistrerPaiement);
router.delete("/salaires/paiements/:paiementId", supprimerPaiement);
router.get("/finances/resume-annuel", resumeAnnuelFerme);

// Ventes — le propriétaire saisit au même titre que l'ouvrier
router.get("/bandes/:bandeId/ventes", registreVentes);
router.post("/bandes/:bandeId/ventes", enregistrerVente);
router.post("/ventes/:venteId/details", detaillerLot);
router.delete("/ventes/:venteId", supprimerVente);
router.delete("/ventes/details/:detailId", supprimerDetail);

// Réceptions de stock — le propriétaire complète les prix des achats
// qu'il a réglés lui-même chez le fournisseur
// Les poulaillers qui attendent un prix — et eux seuls.
router.get("/receptions/a-chiffrer", receptionsAChiffrer);
router.get("/poulaillers/:poulaillerId/receptions", registreReceptions);
router.patch("/receptions/:origine/:receptionId/prix", renseignerPrix);
// Nommer un produit photographié : seuls les « autres produits » en ont
// besoin, d'où l'origine fixée dans le chemin plutôt que paramétrée.
router.patch("/receptions/autre/:receptionId/nom", nommerProduit);

// Personnel et frais — les seules autres écritures autorisées
router.post("/personnel", ajouterOuvrier);
router.patch("/personnel/:personnelId", modifierOuvrier);
router.delete("/personnel/:personnelId", retirerOuvrier);

// Bâtiment, matériel et loyer : les charges de la ferme, réparties sur
// les bandes.
router.get("/charges-ferme", chargesDeLaFerme);
router.post("/investissements", ajouterInvestissement);
router.patch("/investissements/:id", modifierInvestissement);
router.delete("/investissements/:id", supprimerInvestissement);
router.post("/locations", ajouterLocation);
router.patch("/locations/:id", modifierLocation);
router.delete("/locations/:id", supprimerLocation);
router.patch("/poulaillers/:poulaillerId/bandes-par-an", reglerBandesParAn);

router.post("/frais", ajouterFrais);
router.delete("/frais/:fraisId", supprimerFrais);

router.patch("/profil", modifierProfil);

// Notifications push
router.get("/push/cle", clePublique);
router.post("/push/abonnement", abonner);
router.post("/push/desabonnement", desabonner);
router.post("/push/test", tester);

module.exports = router;
