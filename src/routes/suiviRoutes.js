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
const {
  lirePesee,
  ajouterUnPoids,
  supprimerUnPoids,
  validerUnePesee,
} = require("../controllers/peseeController");

router.use(verifierToken);
// Barrage de paiement : aucune écriture tant que la facture de la
// bande en cours est verrouillée (services/verrou.js).
router.use(exigerPoulaillerOuvert);
router.use(verifierProprietaireBande);

router.post("/vaccinations", enregistrerVaccination);
router.post("/traitements", enregistrerTraitement);
router.post("/pesages", enregistrerPesage);
router.post("/produits-utilises", enregistrerProduitsUtilises);

// LA PESÉE PAR ÉCHANTILLON (Mengué, 9 déc. 2026). Le responsable saisit
// les poids un par un ; la moyenne et l'indice de conversion se
// calculent tout seuls à la validation.
//
// L'ancienne route /pesages reste en place le temps que le nouvel écran
// soit déployé : sans elle, un téléphone qui n'a pas encore rechargé
// l'application ne pourrait plus déclarer de pesage du tout.
router.get("/pesees/:jour", lirePesee);
router.post("/pesees/:jour/poids", ajouterUnPoids);
router.delete("/pesees/:jour/poids/:rang", supprimerUnPoids);
router.post("/pesees/:jour/valider", validerUnePesee);
// Se reprendre dans la journée : le responsable corrige la quantité
// qu'il vient de déclarer, ou la retire. Au-delà, c'est SEDAP.
router.patch("/produits-utilises/:ligneId", corrigerProduitUtilise);

module.exports = router;
