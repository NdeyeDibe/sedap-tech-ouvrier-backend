const express = require("express");
const {
  chargesDeLaFermeAdmin,
  ajouterInvestissementAdmin,
  modifierInvestissementAdmin,
  supprimerInvestissementAdmin,
  ajouterLocationAdmin,
  modifierLocationAdmin,
  supprimerLocationAdmin,
  reglerBandesParAnAdmin,
} = require("../controllers/adminChargesFermeController");
const router = express.Router();
const {
  connexion,
  motDePasseOublie,
  reinitialiser,
  moi,
  modifierMoi,
  modifierMotDePasse,
} = require("../controllers/adminAuthController");
const {
  creerOuvrierResponsable,
  listerOuvriers,
  modifierOuvrier,
  rattacherOuvrier,
  retirerOuvrier,
  supprimerOuvrier,
} = require("../controllers/adminOuvriersController");
const {
  deverrouillerOuvrier,
  deverrouillerProprietaire,
  reinitialiserPinOuvrier,
} = require("../controllers/adminComptesController");
const {
  corrigerBande,
  corrigerSaisie,
  saisirJourneeOubliee,
  detailBandeAdmin,
  photosSaisieAdmin,
  detailSaisieAdmin,
  apercuSuppressionBande,
  supprimerBande,
} = require("../controllers/adminBandesController");
const { corrigerVente, supprimerVente } = require("../controllers/adminVentesController");
const {
  corrigerReception,
  corrigerAutreProduit,
  deplacerReception,
  supprimerReception,
  supprimerAutreProduit,
} = require("../controllers/adminReceptionsController");
const {
  listeClients,
  creerClient,
  ficheClient,
  modifierClient,
  suspendreClient,
  reactiverClient,
  reinitialiserPinClient,
  renvoyerLien,
} = require("../controllers/adminClientsController");
const { tableauDeBord } = require("../controllers/adminTableauDeBordController");
const { listeAlertes, marquerAlerte } = require("../controllers/adminAlertesController");
const push = require("../controllers/adminPushController");
const programme = require("../controllers/adminProgrammeController");
const listes = require("../controllers/adminListesController");
const admins = require("../controllers/adminAdminsController");
const {
  lireSeuils,
  modifierSeuils,
  reinitialiserSeuils,
} = require("../controllers/adminSeuilsController");
const {
  rapportParFerme,
  rapportMensuel,
  rapportAnnuel,
} = require("../controllers/adminRapportsController");
const { comparaisonBandes } = require("../controllers/adminComparaisonController");
const {
  detailFerme,
  ajouterPoulailler,
  communes,
  definirLocalisation,
  rafraichirMeteo,
  packs,
  definirAbonnement,
  apercuSuppressionPoulailler,
  supprimerPoulailler,
} = require("../controllers/adminFermesController");
const {
  listerFactures,
  rattraperFactures,
  modifierFacture,
  enregistrerPaiement,
  supprimerPaiement,
  accorderDelai,
} = require("../controllers/adminFacturationController");
const {
  apercuActe,
  declarerActe,
} = require("../controllers/adminRattrapageController");
const { reprendreBande } = require("../controllers/adminReprisBandeController");
const { exigerAdmin, exigerAdminPrincipal } = require("../middleware/exigerAdmin");

// Interface admin — cahier admin v1.1, annexe A.
// Toutes les routes commencent par /api/admin.

// ------------------------------------------------ authentification (libre)
router.post("/auth/connexion", connexion);
router.post("/auth/mot-de-passe-oublie", motDePasseOublie);
router.post("/auth/reinitialiser", reinitialiser);

// ------------------------------------------- tout ce qui suit : admin actif
router.use(exigerAdmin);

router.get("/auth/moi", moi);
router.patch("/auth/moi", modifierMoi);
router.patch("/auth/mot-de-passe", modifierMotDePasse);

// ---------------------------------------------------------- notifications
// Un abonnement push vaut pour UN appareil : l'admin les règle depuis
// chacun de ses appareils (maquette 19).
router.get("/push/cle", push.clePublique);
router.get("/push/etat", push.etat);
router.post("/push/abonner", push.abonner);
router.patch("/push/preferences", push.modifierPreferences);
router.delete("/push/abonner", push.desabonner);
router.post("/push/test", push.tester);

// ------------------------------------------------------- tableau de bord
router.get("/tableau-de-bord", tableauDeBord);

// ------------------------------------------------------ seuils d'alerte
// ★ Admin principal seulement : ces valeurs gouvernent les trois
// interfaces, un réglage malheureux éteint les alertes de toutes les
// fermes en même temps.
router.get("/seuils", lireSeuils);
router.patch("/seuils", exigerAdminPrincipal, modifierSeuils);
router.delete("/seuils", exigerAdminPrincipal, reinitialiserSeuils);

// --------------------------------------------------- programme sanitaire
// ★ Admin principal. Le programme est un MODÈLE : chaque bande en reçoit
// une copie à son démarrage, modifier ceci ne touche aucune bande en cours.
router.get("/programme", programme.lireProgramme);
router.post("/programme", exigerAdminPrincipal, programme.ajouterActe);
router.patch("/programme/:id", exigerAdminPrincipal, programme.modifierActe);
router.delete("/programme/:id", exigerAdminPrincipal, programme.supprimerActe);

// ------------------------------------------------ listes de référence
// Une valeur déjà utilisée se masque, elle ne se supprime pas : effacer un
// couvoir laisserait les bandes qui en viennent avec une provenance
// orpheline.
router.get("/listes", listes.lireListes);
router.post("/listes", exigerAdminPrincipal, listes.ajouterValeur);
router.patch("/listes/:id", exigerAdminPrincipal, listes.modifierValeur);
router.delete("/listes/:id", exigerAdminPrincipal, listes.supprimerValeur);

// ------------------------------------------------------ administrateurs
// ★ Admin principal. On ne désactive ni son propre compte, ni le dernier
// admin principal actif.
router.get("/administrateurs", admins.listeAdmins);
router.post("/administrateurs", exigerAdminPrincipal, admins.creerAdmin);
router.patch("/administrateurs/:id", exigerAdminPrincipal, admins.modifierAdmin);
router.patch("/administrateurs/:id/actif", exigerAdminPrincipal, admins.changerActivite);
router.post("/administrateurs/:id/renvoyer-lien", exigerAdminPrincipal, admins.renvoyerLien);

// -------------------------------------------------------------- alertes
// Les alertes se recalculent ; seul leur suivi se stocke (migration 021).
// « Traitée » et « Ignorée » ne changent que la liste de SEDAP : le
// propriétaire voit son alerte tant que la situation dure.
router.get("/alertes", listeAlertes);
router.patch("/alertes/suivi", marquerAlerte);

// --------------------------------------------------------------- clients
// SEDAP crée le propriétaire, sa ferme et ses poulaillers en une fois.
router.get("/clients", listeClients);
router.post("/clients", creerClient);

// La fiche d'un propriétaire, et tout ce qu'on peut y décider (maquettes
// 12 et 13). La suspension n'efface rien : elle ferme l'accès, au
// propriétaire comme aux ouvriers de sa ferme.
router.get("/clients/:id", ficheClient);
router.patch("/clients/:id", modifierClient);
router.patch("/clients/:id/suspendre", suspendreClient);
router.patch("/clients/:id/reactiver", reactiverClient);
router.post("/clients/:id/reinitialiser-pin", reinitialiserPinClient);
router.post("/clients/:id/renvoyer-lien", renvoyerLien);

// -------------------------------------------------------------- rapports
// Trois vues du même exercice : par ferme, par mois, par année. Les
// chiffres sortent de bilans_bandes et de utils/finances.js — ceux-là
// mêmes qui alimentent les bilans du propriétaire.
router.get("/rapports/par-ferme", rapportParFerme);
// Comparer les bandes d'une ferme entre elles, toutes années confondues :
// les bilans disent ce qu'une bande a donné, celui-ci dit pourquoi.
router.get("/rapports/fermes/:fermeId/comparaison", comparaisonBandes);
router.get("/rapports/mensuel", rapportMensuel);
router.get("/rapports/annuel", rapportAnnuel);

// ---------------------------------------------------------------- fermes
router.get("/fermes/:id", detailFerme);
// Une ferme s'agrandit après la création du compte : on ajoute le bâtiment
// ici plutôt que de refaire passer le client par la création.
router.post("/fermes/:id/poulaillers", ajouterPoulailler);

// Localisation d'une ferme et prévisions : ce qui rend possible l'alerte
// chaleur. La liste des communes est en dur côté serveur (communes.js).
router.get("/communes", communes);
router.patch("/fermes/:id/localisation", definirLocalisation);
router.post("/meteo/rafraichir", rafraichirMeteo);

// Abonnement : le pack souscrit et la date d'ouverture du compte, d'où
// découlent les 4 mois gratuits puis la facturation.
router.get("/packs", packs);
router.patch("/poulaillers/:id/abonnement", definirAbonnement);
// Reprendre une ferme dont la bande a déjà commencé : SEDAP crée la
// bande en disant où elle en est. Réservé à l'admin — créer une bande
// engage la facturation, et trois créateurs possibles produiraient des
// doublons.
router.post("/poulaillers/:poulaillerId/reprendre-bande", reprendreBande);

// Suppression d'un poulailler : l'aperçu d'abord, l'effacement ensuite.
// Deux routes et non une, parce qu'on ne décide pas de détruire ce qu'on
// n'a pas vu.
router.get("/poulaillers/:id/suppression", apercuSuppressionPoulailler);
router.delete("/poulaillers/:id", supprimerPoulailler);

// Facturation : une facture par bande, émise à son ouverture, et les
// encaissements saisis par SEDAP tant qu'aucun agrégateur n'est branché.
router.get("/fermes/:id/factures", listerFactures);
router.post("/fermes/:id/factures/rattrapage", rattraperFactures);
router.patch("/factures/:id", modifierFacture);
router.post("/factures/:id/paiements", enregistrerPaiement);
router.delete("/paiements/:id", supprimerPaiement);
// Soupape du verrou automatique : repousser l'échéance sans encaisser.
router.patch("/factures/:id/delai", accorderDelai);

// ------------------------------------------------ ouvriers responsables
// Remplace l'ancienne route publique /api/auth/pre-inscrire.
router.post("/poulaillers/:id/ouvrier", creerOuvrierResponsable);

// --------------------------------------------------------------- bandes
// Correction des chiffres saisis par l'ouvrier (reçus, morts à l'arrivée…).
router.get("/bandes/:id", detailBandeAdmin);
router.patch("/bandes/:id", corrigerBande);
// Défaire une bande : la créée par erreur, celle de test qui bloque le
// poulailler. Réservé à l'administrateur principal, comme la
// suppression d'un poulailler.
router.get("/bandes/:id/suppression", apercuSuppressionBande);
router.delete("/bandes/:id", exigerAdminPrincipal, supprimerBande);
// Rattrape une faute de frappe sur une journée déjà verrouillée.
router.patch("/bandes/:id/saisies/:date", corrigerSaisie);
// POST = la journée n'existe pas encore (oubli) ; PATCH = elle existe et
// on la corrige. Deux verbes, deux intentions, aucun risque de confondre.
router.post("/bandes/:id/saisies/:date", saisirJourneeOubliee);
// Rattrapage du programme sanitaire : déclarer après coup qu'un acte a
// été administré, ou corriger un poids. Le responsable ne peut rien
// saisir hors de la fenêtre de l'acte — sans cette porte, un soin
// réellement fait restait en retard jusqu'à la fin de la bande.
// L'aperçu d'abord, la déclaration ensuite : on annonce ce qui sera
// retiré du stock avant de le retirer.
router.get("/bandes/:bandeId/actes/:ordre", apercuActe);
router.post("/bandes/:bandeId/actes/:ordre", declarerActe);

// Les photos de mortalité et le vocal de santé d'une journée : SEDAP juge
// sur pièces avant de corriger un chiffre.
router.get("/bandes/:bandeId/saisies/:date/photos", photosSaisieAdmin);
// Le détail chiffré d'une journée : lignes d'aliment et produits
// consommés, avec le stock restant. C'est ce que la fenêtre de correction
// affiche avant de laisser SEDAP toucher aux quantités.
router.get("/bandes/:bandeId/saisies/:date/detail", detailSaisieAdmin);

// ---------------------------------------------------------------- ventes
// Une vente fausse déforme le bilan : SEDAP peut la corriger ou la retirer.
router.patch("/ventes/:id", corrigerVente);
router.delete("/ventes/:id", supprimerVente);

// ------------------------------------------------------------ réceptions
// Corriger une quantité reçue ajuste aussi le stock disponible.
// Deux routes et non une : l'identifiant seul ne dit pas de quelle table
// il vient — un n° 7 existe dans les deux. Le segment « autre » lève
// l'ambiguïté, comme côté propriétaire (/receptions/autre/:id/prix).
// Déclarée avant l'autre pour que « autre » ne soit jamais pris pour un id.
router.patch("/receptions/autre/:id", corrigerAutreProduit);
// Ranger une réception sous un autre produit de la même catégorie :
// l'aliment croissance enregistré en démarrage (relevé le 25 nov. 2026).
router.patch("/receptions/:id/produit", deplacerReception);
router.patch("/receptions/:id", corrigerReception);
// Supprimer une réception qui n'aurait jamais dû exister. Même ordre :
// « autre » d'abord, pour qu'il ne soit jamais pris pour un identifiant.
router.delete("/receptions/autre/:id", supprimerAutreProduit);
router.delete("/receptions/:id", supprimerReception);

// ------------------------------------------------------ comptes bloqués
// Trois mauvais PIN et le compte se verrouille : SEDAP le rouvre d'ici.
// Tous les comptes responsables, rattachés ou non : sans cet écran, un
// compte retiré de son poste devient introuvable alors que son numéro
// reste pris (cas Tchernandjai, oct. 2026).
router.get("/ouvriers", listerOuvriers);
// Corriger un nom ou un numéro plutôt que de créer un second compte.
router.patch("/ouvriers/:id", modifierOuvrier);
router.patch("/ouvriers/:id/rattacher", rattacherOuvrier);
router.patch("/ouvriers/:id/retirer", retirerOuvrier);
router.delete("/ouvriers/:id", supprimerOuvrier);
router.patch("/ouvriers/:id/deverrouiller", deverrouillerOuvrier);
router.patch("/proprietaires/:id/deverrouiller", deverrouillerProprietaire);

// Code oublié, et non trois essais ratés : on efface le PIN, l'ouvrier en
// choisit un nouveau au prochain démarrage de l'appli.
router.post("/ouvriers/:id/reinitialiser-pin", reinitialiserPinOuvrier);

// ------------------------------------------- charges de la ferme (SEDAP)
// Bâtiment, matériel et loyer : le propriétaire les saisit lui-même,
// mais il se trompe ou ne le fait pas, et c'est SEDAP qu'on appelle
// (Mengué, 16 déc. 2026). Mêmes tables, mêmes règles, et tout au journal.
router.get("/fermes/:fermeId/charges", chargesDeLaFermeAdmin);
router.post("/fermes/:fermeId/investissements", ajouterInvestissementAdmin);
router.patch("/fermes/:fermeId/investissements/:id", modifierInvestissementAdmin);
router.delete("/fermes/:fermeId/investissements/:id", supprimerInvestissementAdmin);
router.post("/fermes/:fermeId/locations", ajouterLocationAdmin);
router.patch("/fermes/:fermeId/locations/:id", modifierLocationAdmin);
router.delete("/fermes/:fermeId/locations/:id", supprimerLocationAdmin);
router.patch(
  "/fermes/:fermeId/poulaillers/:poulaillerId/bandes-par-an",
  reglerBandesParAnAdmin
);

module.exports = router;
