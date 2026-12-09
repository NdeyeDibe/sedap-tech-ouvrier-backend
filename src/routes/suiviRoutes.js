const express = require("express");
const router = express.Router({ mergeParams: true });
const verifierToken = require("../middleware/auth");
const exigerPoulaillerOuvert = require("../middleware/exigerPoulaillerOuvert");
const verifierProprietaireBande = require("../middleware/verifierProprietaireBande");
const {
  enregistrerVaccination,
  enregistrerTraitement,
  enregistrerPesage,
  enregistrerProduitsUtilises,
  corrigerProduitUtilise,
} = require("../controllers/suiviController");

router.use(verifierToken);
// Barrage de paiement : aucune écriture tant que la facture de la
// bande en cours est verrouillée (services/verrou.js).
router.use(exigerPoulaillerOuvert);
router.use(verifierProprietaireBande);

router.post("/vaccinations", enregistrerVaccination);
router.post("/traitements", enregistrerTraitement);
router.post("/pesages", enregistrerPesage);
router.post("/produits-utilises", enregistrerProduitsUtilises);
// Se reprendre dans la journée : le responsable corrige la quantité
// qu'il vient de déclarer, ou la retire. Au-delà, c'est SEDAP.
router.patch("/produits-utilises/:ligneId", corrigerProduitUtilise);

module.exports = router;
