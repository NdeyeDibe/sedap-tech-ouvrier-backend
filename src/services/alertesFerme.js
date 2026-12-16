const pool = require("../db/pool");
const { alertesBande, statutBande, kgDistribues, niveauLePlusGrave } = require("../utils/alertes");
const { seuilsActuels } = require("./seuils");
const { soucheReferentiel, calculerIca, statutIca, CONSEIL_COURT } = require("../utils/ica");

const KG_PAR_SAC_ALIMENT = 50;
// Aucun sac d'aliment de 50 kg ne se vend en dessous : en dessous, c'est
// un prix au kilo saisi avant la correction de novembre 2026.
const PRIX_SAC_PLANCHER = 2000;

// État courant des poulaillers d'un propriétaire — ou de toutes les fermes
// pour l'admin SEDAP —, alertes comprises.
//
// Quatre lecteurs en ont besoin : le tableau de bord propriétaire, la liste
// des alertes, la surveillance automatique qui envoie les notifications, et
// le tableau de bord admin. Tout passe
// par ici, pour qu'une alerte visible dans l'appli soit exactement celle
// qui a été notifiée — et inversement.

// Heure à partir de laquelle une saisie du jour incomplète devient une
// alerte. Heure de Dakar, quel que soit le fuseau du serveur.
// Valeur d'origine, conservée pour les écrans qui l'affichent avant tout
// chargement. La valeur en vigueur vient de services/seuils.js.
const HEURE_LIMITE_SAISIE = "18:00";

// Un pesage oublié ne se rattrape pas (il est lié à un jour précis) :
// on le signale pendant 2 jours, le temps que le propriétaire réagisse,
// puis il ne reste visible que dans le programme du poulailler.
// Idem : valeur d'origine seulement, le réglage en vigueur est en base.
const JOURS_ALERTE_PESAGE = 2;

const REQUETE_FERME = `
  SELECT
    f.id                 AS ferme_id,
    f.nom                AS ferme_nom,
    pl.id                AS poulailler_id,
    pl.nom               AS poulailler_nom,
    pl.capacite          AS poulailler_capacite,
    b.id                 AS bande_id,
    b.numero             AS bande_numero,
    b.statut,
    b.date_debut,
    -- Le jour du démarrage est J1, pas J0.
    (current_date - b.date_debut::date + 1) AS age_jours,
    b.poussins_commandes,
    b.poussins_recus,
    b.morts_a_larrivee,
    -- De quoi calculer l'indice de conversion sans seconde requête :
    -- la souche donne l'objectif, le poids d'arrivée donne le gain.
    b.souche,
    b.poids_reception_g,

    -- La dernière pesée, avec de quoi juger la croissance ET l'indice de
    -- conversion sans une requête de plus par bande. Le tableau de bord
    -- de SEDAP charge toutes les fermes d'un coup : une sous-requête par
    -- poulailler se paie cher.
    (SELECT json_build_object(
              'jour', pe.jour_bande,
              'poidsG', pe.poids_g,
              'date', pe.date_saisie,
              'poidsMinG', pa.poids_min_g,
              'poidsMaxG', pa.poids_max_g,
              'alimentKg', (SELECT coalesce(sum(sa.sacs * 50 + sa.kg_supplementaires), 0)
                              FROM saisies_alimentation sa
                             WHERE sa.bande_id = b.id
                               AND sa.date_saisie - b.date_debut::date + 1 <= pe.jour_bande),
              'morts', (SELECT coalesce(sum(sm.mortalite), 0) FROM saisies_mortalite sm
                         WHERE sm.bande_id = b.id
                           AND sm.date_saisie - b.date_debut::date + 1 <= pe.jour_bande),
              'vendus', (SELECT coalesce(sum(v.quantite), 0) FROM ventes v
                          WHERE v.bande_id = b.id
                            AND v.date_vente::date - b.date_debut::date + 1 <= pe.jour_bande))
       FROM pesages pe
       LEFT JOIN programme_actes_bande pa
              ON pa.bande_id = pe.bande_id
             AND pa.type = 'pesage'
             AND pa.jour_debut = pe.jour_bande
      WHERE pe.bande_id = b.id
      ORDER BY pe.jour_bande DESC
      LIMIT 1) AS derniere_pesee,

    -- Prix du dernier sac de 50 kg reçu sur ce poulailler. C'est lui qui
    -- transforme un écart en kilos en un montant que le propriétaire lit
    -- sans calculer. Inconnu, l'alerte s'en tient aux kilos plutôt que
    -- d'avancer un chiffre inventé.
    (SELECT rf.prix_unitaire FROM receptions_ferme rf
      WHERE rf.poulailler_id = pl.id AND rf.poste = 'aliment'
        AND rf.prix_unitaire IS NOT NULL
      ORDER BY rf.date_reception DESC
      LIMIT 1) AS prix_sac_aliment,
    e.morts,
    e.vendus,
    e.restant,
    e.taux_mortalite,
    r.sujets_sans_prix,

    coalesce((
      SELECT sum(v.quantite) FROM ventes v
       WHERE v.bande_id = b.id AND v.type_vente = 'ramassage'
    ), 0) AS ramasses,
    coalesce((
      SELECT sum(v.quantite) FROM ventes v
       WHERE v.bande_id = b.id AND v.type_vente = 'ferme'
    ), 0) AS vendus_ferme,

    -- Mortalité du jour et des trois jours précédents.
    coalesce((
      SELECT sm.mortalite FROM saisies_mortalite sm
       WHERE sm.bande_id = b.id AND sm.date_saisie = current_date
    ), 0) AS morts_du_jour,
    coalesce((
      SELECT array_agg(sm.mortalite ORDER BY sm.date_saisie DESC)
        FROM (
          SELECT mortalite, date_saisie FROM saisies_mortalite
           WHERE bande_id = b.id AND date_saisie < current_date
           ORDER BY date_saisie DESC LIMIT 3
        ) sm
    ), '{}') AS morts_precedents,

    coalesce((
      SELECT ss.etat FROM saisies_sante ss
       WHERE ss.bande_id = b.id AND ss.date_saisie = current_date
    ), 'bien') AS etat_ouvrier,

    -- La dernière vaccination faite avec trop peu de doses. Depuis le
    -- 14 nov. 2026, un stock court n'interdit plus de vacciner : on
    -- déduit ce qui reste et on enregistre l'acte. L'écart doit alors
    -- remonter à SEDAP, sinon personne n'apprendrait qu'une bande a été
    -- vaccinée à moitié.
    -- On compare des DOSES à des SUJETS, pas des flacons à des flacons :
    -- deux contenances peuvent se mélanger dans une même vaccination
    -- (4 flacons de 1 000 et un de 500), et « 5 flacons » ne dirait pas
    -- si la bande est couverte. Les sujets non vaccinés, si.
    (SELECT json_build_object(
              'vaccin', v.vaccin_nom,
              'jour', v.jour_bande,
              'doses', v.doses_utilisees,
              'sujets', v.doses_necessaires,
              'date', v.date_saisie)
       FROM vaccinations v
      WHERE v.bande_id = b.id
        AND v.doses_necessaires IS NOT NULL
        AND v.doses_utilisees IS NOT NULL
        AND v.doses_utilisees < v.doses_necessaires
      ORDER BY v.date_saisie DESC, v.id DESC
      LIMIT 1) AS vaccin_sous_dose,

    -- Les trois saisies du jour : faites ou non.
    EXISTS (SELECT 1 FROM saisies_mortalite sm
             WHERE sm.bande_id = b.id AND sm.date_saisie = current_date) AS mortalite_faite,
    EXISTS (SELECT 1 FROM saisies_sante ss
             WHERE ss.bande_id = b.id AND ss.date_saisie = current_date) AS sante_faite,
    -- « Vu, rien à déclarer » (pas de stock d'aliment) compte comme une
    -- saisie faite : l'ouvrier est passé par l'étape, il n'avait rien à
    -- distribuer. Même règle que l'écran de l'ouvrier (saisieController).
    (EXISTS (SELECT 1 FROM saisies_alimentation sa
              WHERE sa.bande_id = b.id AND sa.date_saisie = current_date)
     OR EXISTS (SELECT 1 FROM saisies_sans_donnee sd
                 WHERE sd.bande_id = b.id AND sd.date_saisie = current_date
                   AND sd.etape = 'alimentation')) AS alimentation_faite,
    (now() AT TIME ZONE 'Africa/Dakar')::time >= $4::time AS heure_limite_passee,

    -- Réceptions rattachées à cette bande dont le prix n'a pas encore été
    -- renseigné par le propriétaire (vue receptions_ferme, migration 015).
    -- Les poussins en font partie depuis 019 ; poussins_sans_prix les isole
    -- pour le message de l'alerte.
    coalesce((
      SELECT count(*) FROM receptions_ferme rf
       WHERE rf.bande_id = b.id AND rf.prix_unitaire IS NULL
    ), 0) AS receptions_sans_prix,
    (b.prix_unitaire_poussin IS NULL) AS poussins_sans_prix,

    -- Depuis quand le plus ancien prix manque : réception (poussins compris)
    -- ou lot de ramassage pas entièrement détaillé. Sert à passer l'alerte
    -- « À chiffrer » au rouge (utils/alertes.js). least() ignore les NULL.
    least(
      (SELECT min(rf.date_reception) FROM receptions_ferme rf
        WHERE rf.bande_id = b.id AND rf.prix_unitaire IS NULL),
      (SELECT min(v.date_vente) FROM ventes v
        WHERE v.bande_id = b.id AND v.type_vente = 'ramassage'
          AND v.quantite > coalesce((SELECT sum(d.quantite) FROM ventes_details d
                                      WHERE d.vente_id = v.id), 0))
    ) AS a_chiffrer_depuis,

    coalesce((
      SELECT sum(sp.quantite) FROM stock_produits sp
       WHERE sp.poulailler_id = pl.id AND sp.produit_id = 'aliment'
    ), 0) AS aliment_restant_kg,

    coalesce((
      SELECT sum(sa.sacs) FROM saisies_alimentation sa
       WHERE sa.bande_id = b.id AND sa.date_saisie = current_date - 1
    ), 0) AS sacs_hier,
    coalesce((
      SELECT sum(sa.kg_supplementaires) FROM saisies_alimentation sa
       WHERE sa.bande_id = b.id AND sa.date_saisie = current_date - 1
    ), 0) AS kg_hier,

    pe.prenom     AS ouvrier_prenom,
    pe.telephone  AS ouvrier_telephone,
    -- Compte bloqué après 3 mauvais codes : le responsable ne peut plus
    -- rien saisir du tout. C'est une alerte à part entière, pas un détail
    -- technique — elle remonte au propriétaire et à SEDAP.
    coalesce(o.compte_verrouille, false) AS ouvrier_verrouille,
    o.verrouille_le AS ouvrier_verrouille_le,
    -- Prévision de DEMAIN pour la commune de la ferme : l'alerte chaleur
    -- sert à préparer la journée (eau fraîche, rideaux, densité), pas à
    -- constater après coup.
    (SELECT pm.tmax FROM previsions_meteo pm
      WHERE pm.ferme_id = f.id AND pm.jour = current_date + 1) AS tmax_demain,
    f.commune AS ferme_commune

  FROM poulaillers pl
  JOIN fermes f ON f.id = pl.ferme_id
  LEFT JOIN bandes b ON b.poulailler_id = pl.id AND b.statut <> 'terminee'
  LEFT JOIN etat_bandes e ON e.bande_id = b.id
  LEFT JOIN recettes_bandes r ON r.bande_id = b.id
  LEFT JOIN personnel pe
    ON pe.poulailler_id = pl.id
   AND pe.role = 'responsable'
   AND pe.fin_fonction IS NULL
  LEFT JOIN ouvriers o ON o.id = pe.ouvrier_id
  -- $3 n'est vrai que pour l'admin (chargerToutesLesFermes). Un paramètre
  -- explicite plutôt qu'un propriétaire NULL : un identifiant manquant par
  -- erreur côté propriétaire ne doit jamais ouvrir toutes les fermes.
  WHERE ($3::boolean OR f.proprietaire_id = $1)
    AND ($2::int IS NULL OR pl.id = $2)
    -- Un poulailler archivé disparaît des listes ; son historique reste
    -- dans les rapports (cahier admin VIII).
    AND pl.archive_le IS NULL
    -- Une ferme suspendue ne produit plus d'alertes ni de notifications :
    -- personne n'y saisit plus, « saisie manquante » n'aurait aucun sens
    -- (cahier admin VII, maquette 13). Ses données restent consultables.
    AND (SELECT p.suspendu_le FROM proprietaires p WHERE p.id = f.proprietaire_id) IS NULL
  ORDER BY f.id, pl.id
`;

// Actes du programme sanitaire en retard : le premier vaccin manqué, et le
// pesage manqué le plus récent s'il date de moins de N jours ($2).
const REQUETE_RETARDS = `
  SELECT bande_id, type, nom, jour_debut, date_limite
    FROM programme_bandes
   WHERE bande_id = ANY($1)
     AND en_retard
     AND (
       type = 'vaccin'
       OR (type = 'pesage' AND date_limite >= current_date - $2::int)
     )
   ORDER BY ordre
`;

/**
 * Ce que la dernière pesée dit de la croissance et du coût de l'aliment.
 *
 * Les deux alertes qui en sortent sont les seules à chiffrer ce qu'un
 * écart COÛTE. C'est la demande de Mengué et des partenaires du 10 déc.
 * 2026 : un propriétaire n'a que faire d'apprendre qu'une saisie manque,
 * il veut savoir si sa bande lui rapportera moins que prévu.
 *
 * Rien n'est inventé : sans poids de réception, sans aliment déclaré ou
 * sans cible au référentiel, on ne renvoie rien plutôt qu'un chiffre
 * approximatif — une alerte fausse coûte plus cher que pas d'alerte.
 */
function lectureDeLaPesee(ligne, cibles) {
  const pesee = ligne.derniere_pesee;
  const poidsInitialG = ligne.poids_reception_g;
  if (!pesee || poidsInitialG == null) return { croissance: null, conversion: null };

  const poidsG = Number(pesee.poidsG);
  const jour = Number(pesee.jour);
  const effectif =
    Number(ligne.poussins_recus) -
    Number(ligne.morts_a_larrivee ?? 0) -
    Number(pesee.morts) -
    Number(pesee.vendus);

  // Le prix du kilo d'aliment, quand une réception l'a donné.
  //
  // Le prix saisi est celui d'UN SAC de 50 kg (règle de la maison : le
  // responsable compte des sacs, le serveur convertit). Les réceptions
  // d'avant la correction de novembre 2026 portaient parfois un prix au
  // kilo ; un sac à moins de PRIX_SAC_PLANCHER est forcément l'une
  // d'elles, et on préfère ne pas chiffrer plutôt qu'annoncer un montant
  // cinquante fois trop petit.
  const prixSac = ligne.prix_sac_aliment == null ? null : Number(ligne.prix_sac_aliment);
  const prixKg =
    prixSac !== null && prixSac >= PRIX_SAC_PLANCHER ? prixSac / KG_PAR_SAC_ALIMENT : null;

  // CROISSANCE : seulement sous la borne BASSE. Un poulet trop lourd
  // n'est pas un problème pour celui qui le vend.
  let croissance = null;
  if (pesee.poidsMinG != null && poidsG < Number(pesee.poidsMinG)) {
    const manqueG = Number(pesee.poidsMinG) - poidsG;
    const cible = cibles.get(`${soucheReferentiel(ligne.souche).referentiel}|${jour}`);
    // Ce que coûterait le rattrapage : les kilos manquants sur toute la
    // bande, payés au tarif NORMAL de la souche (l'indice cible), pas au
    // tarif dégradé — on chiffre le retard, pas la mauvaise conduite.
    const kgManquants = (manqueG / 1000) * effectif;
    const alimentKg = cible ? kgManquants * cible.cible : null;
    croissance = {
      jour,
      poidsG,
      poidsMinG: Number(pesee.poidsMinG),
      poidsMaxG: pesee.poidsMaxG == null ? null : Number(pesee.poidsMaxG),
      manqueG,
      alimentKg: alimentKg === null ? null : Math.round(alimentKg),
      cout: alimentKg !== null && prixKg !== null ? Math.round(alimentKg * prixKg) : null,
      date: pesee.date,
    };
  }

  // CONVERSION : l'aliment qu'il a fallu pour un kilo de poulet, contre
  // l'objectif de la souche au même jour.
  let conversion = null;
  const alimentKg = Number(pesee.alimentKg);
  const ic = calculerIca({
    alimentKg,
    effectifVivant: effectif,
    poidsMoyenG: poidsG,
    poidsInitialG: Number(poidsInitialG),
  });
  const cible = cibles.get(`${soucheReferentiel(ligne.souche).referentiel}|${jour}`);
  const statut = statutIca(ic, cible?.cible ?? null);

  if (ic !== null && cible && (statut === "orange" || statut === "rouge")) {
    // Le surcoût est une soustraction, pas une estimation : l'aliment
    // réellement consommé moins celui qu'il aurait fallu pour le même
    // poids produit.
    const gainKg = (effectif * (poidsG - Number(poidsInitialG))) / 1000;
    const alimentNormalKg = cible.cible * gainKg;
    const surcoutKg = Math.round(alimentKg - alimentNormalKg);
    conversion = {
      jour,
      ic,
      cible: cible.cible,
      estimation: cible.estimation,
      statut,
      surcoutKg,
      cout: prixKg === null ? null : Math.round(surcoutKg * prixKg),
      // Ce qu'il y a à faire, pas seulement ce qui ne va pas : une
      // alerte qui ne dit pas quoi vérifier laisse le propriétaire
      // appeler son responsable sans savoir quoi lui demander.
      conseil: CONSEIL_COURT[statut] ?? null,
      date: pesee.date,
    };
  }

  return { croissance, conversion };
}

function construireBande(ligne, retards = [], cibles = new Map()) {
  const vaccin = retards.find((r) => r.type === "vaccin");
  const pesage = retards.filter((r) => r.type === "pesage").pop();

  const saisiesManquantes = ligne.heure_limite_passee
    ? ["mortalite", "sante", "alimentation"].filter((s) => !ligne[`${s}_faite`])
    : [];

  return {
    mortsDuJour: Number(ligne.morts_du_jour),
    sujetsVivants: Number(ligne.restant),
    ageJours: Number(ligne.age_jours),
    mortsJoursPrecedents: (ligne.morts_precedents || []).map(Number),
    etatOuvrier: ligne.etat_ouvrier,
    stockRestantKg: Number(ligne.aliment_restant_kg),
    distribueVeilleKg: kgDistribues({
      sacs: ligne.sacs_hier,
      kg_supplementaires: ligne.kg_hier,
    }),
    prochainVaccin: vaccin
      ? {
          nom: vaccin.nom,
          jour: vaccin.jour_debut,
          datePrevue: vaccin.date_limite,
          confirme: false,
        }
      : null,
    // dateLimite : depuis quand le pesage est en retard. Sans elle,
    // l'alerte ne pouvait pas dire au propriétaire si ça date d'hier ou
    // de deux semaines.
    pesageManque: pesage ? { jour: pesage.jour_debut, dateLimite: pesage.date_limite } : null,
    receptionsSansPrix: Number(ligne.receptions_sans_prix),
    poussinsSansPrix: ligne.poussins_sans_prix === true,
    sujetsSansPrix: Number(ligne.sujets_sans_prix ?? 0),
    aChiffrerDepuis: ligne.a_chiffrer_depuis,
    saisiesManquantes,
    ...lectureDeLaPesee(ligne, cibles),
  };
}

// Renvoie les lignes de la requête, chacune complétée de ses alertes et de
// son niveau (ok, surveiller, urgent). Un poulailler sans bande active n'a rien à surveiller.
async function chargerFerme(proprietaireId, poulaillerId = null) {
  return charger([proprietaireId, poulaillerId, false]);
}

// Toutes les fermes — réservé au tableau de bord et aux alertes de l'admin.
async function chargerToutesLesFermes() {
  return charger([null, null, true]);
}

async function charger(parametres) {
  // parametres[2] vaut true pour la vue de SEDAP. Certaines alertes lui
  // sont réservées (voir « pourAdmin » plus bas) : le propriétaire ne
  // doit ni les voir, ni être notifié, ni trouver son poulailler en
  // rouge sans savoir pourquoi.
  const vueAdmin = parametres[2] === true;
  // Les seuils réglables (maquette 20) partent en paramètres : ils
  // changent sans redéploiement, la requête ne peut donc plus les figer à
  // la construction du module.
  const seuils = seuilsActuels();

  const { rows } = await pool.query(REQUETE_FERME, [
    ...parametres,
    seuils.heure_controle_saisies,
  ]);

  const bandeIds = rows.filter((l) => l.bande_id).map((l) => l.bande_id);

  // Les objectifs d'indice de conversion, chargés une fois pour toutes
  // les fermes : 90 lignes, contre une requête par bande si on passait
  // par le service de l'indice.
  const { rows: referentiel } = await pool.query(
    "SELECT souche, jour, cible, estimation FROM referentiel_ica"
  );
  const cibles = new Map(
    referentiel.map((r) => [
      `${r.souche}|${Number(r.jour)}`,
      { cible: Number(r.cible), estimation: r.estimation === true },
    ])
  );

  const retardsParBande = {};
  if (bandeIds.length > 0) {
    const { rows: retards } = await pool.query(REQUETE_RETARDS, [
      bandeIds,
      seuils.pesage_jours_signalement,
    ]);
    for (const r of retards) {
      (retardsParBande[r.bande_id] ??= []).push(r);
    }
  }

  return rows.map((ligne) => {
    // Le compte verrouillé ne dépend pas de la bande : un responsable
    // bloqué le reste même entre deux bandes, et c'est justement à ce
    // moment-là qu'on risque de l'oublier. L'alerte est donc construite
    // ici, à côté de celles de la bande, et pas dans alertesBande().
    const alertesCompte = ligne.ouvrier_verrouille
      ? [
          {
            type: "compte",
            cle: "verrouille",
            niveau: "urgent",
            titre: "Compte verrouillé",
            message: `${ligne.ouvrier_prenom ?? "Le responsable"} ne peut plus se connecter : 3 codes faux. Aucune saisie n'est possible tant que SEDAP n'a pas rouvert son compte.`,
            // La vraie date du blocage quand on la connaît (colonne
            // ajoutée en oct. 2026) ; sinon rien, plutôt qu'une
            // ancienneté inventée sur les comptes bloqués avant.
            depuis: ligne.ouvrier_verrouille_le
              ? new Date(ligne.ouvrier_verrouille_le).toISOString().slice(0, 10)
              : null,
          },
        ]
      : [];

    // Chaleur annoncée pour demain. Ne concerne que les bandes assez
    // avancées : avant quinze jours, un poussin a encore besoin de
    // chaleur, et l'alerte dirait le contraire de ce qu'il faut faire.
    //
    // POUR SEDAP SEULEMENT (pourAdmin). Décision Ndeye et Mengué, oct.
    // 2026 : le conseil à donner dépend du poulailler — son orientation,
    // ses rideaux, son point d'eau, la densité du jour. Un texte
    // automatique envoyé au responsable serait forcément générique, et
    // c'est précisément ce que les packs JAMM et JARIN promettent de ne
    // pas être. SEDAP voit l'alerte et appelle l'éleveur.
    //
    // Le message est donc écrit pour SEDAP : des faits et une consigne
    // d'action, pas des conseils d'élevage.
    const jourBande = ligne.bande_id ? Number(ligne.age_jours ?? 0) : 0;
    const chaleur =
      vueAdmin &&
      ligne.bande_id &&
      ligne.tmax_demain !== null &&
      ligne.tmax_demain !== undefined &&
      Number(ligne.tmax_demain) >= seuils.chaleur_tmax &&
      jourBande >= seuils.chaleur_age_min
        ? [
            {
              type: "chaleur",
              cle: "demain",
              niveau: "urgent",
              titre: "Forte chaleur demain",
              pourAdmin: true,
              message:
                `${Math.round(Number(ligne.tmax_demain))} °C annoncés demain` +
                `${ligne.ferme_commune ? ` à ${ligne.ferme_commune}` : ""}, ` +
                `sur une bande de ${jourBande} jours. Appeler le responsable pour les consignes.`,
              // Une prévision parle de demain : elle date d'aujourd'hui.
              depuis: new Date().toISOString().slice(0, 10),
            },
          ]
        : [];

    // Plus de poussins reçus que le bâtiment n'en tient.
    //
    // POUR SEDAP SEULEMENT. Le responsable a déjà confirmé le chiffre au
    // démarrage (bandeController) : le lui répéter tous les jours ne
    // servirait à rien. En revanche SEDAP doit le savoir, parce que
    // c'est l'un ou l'autre — une faute de frappe qui va fausser la
    // facture de cette bande, ou une capacité enregistrée trop basse
    // qu'il faut corriger. Les deux se règlent par un appel.
    const capacite = Number(ligne.poulailler_capacite ?? 0);
    const recus = Number(ligne.poussins_recus ?? 0);
    const surcharge =
      vueAdmin && ligne.bande_id && capacite > 0 && recus > capacite
        ? [
            {
              type: "capacite",
              cle: "depassee",
              niveau: "surveiller",
              titre: "Effectif au-dessus de la capacité",
              pourAdmin: true,
              message:
                `${recus} poussins reçus pour un poulailler enregistré à ${capacite} sujets. ` +
                `Vérifier avec le responsable : faute de frappe, ou capacité à corriger — ` +
                `la facture de cette bande est calculée sur l'effectif saisi.`,
              depuis: ligne.date_debut
                ? new Date(ligne.date_debut).toISOString().slice(0, 10)
                : null,
            },
          ]
        : [];

    // Vacciné avec trop peu de doses. Visible du propriétaire comme de
    // SEDAP : c'est lui qui paie le vaccin, et c'est sa bande qui est
    // mal protégée. « surveiller » et non « urgent » — l'acte a bien été
    // fait, c'est la couverture qui est incomplète.
    const sousDose = ligne.vaccin_sous_dose;
    const vaccinCourt = sousDose
      ? [
          {
            type: "vaccination",
            cle: "doses_insuffisantes",
            niveau: "surveiller",
            titre: "Bande vaccinée en partie seulement",
            message:
              `${sousDose.vaccin} fait au jour ${sousDose.jour} avec ${sousDose.doses} doses ` +
              `pour ${sousDose.sujets} sujets : ${sousDose.sujets - sousDose.doses} n'ont pas été ` +
              `vaccinés. Prévoir un rappel, et un flacon de plus à la prochaine livraison.`,
            depuis: sousDose.date,
          },
        ]
      : [];

    // « niveau » et non « statut » : ligne.statut est déjà celui de la
    // bande (en_cours, en_vente).
    if (!ligne.bande_id) {
      return {
        ...ligne,
        alertes: alertesCompte,
        niveau: alertesCompte.length > 0 ? "urgent" : "ok",
        saisiesManquantes: [],
      };
    }

    const bande = construireBande(ligne, retardsParBande[ligne.bande_id], cibles);
    const alertes = [...alertesCompte, ...chaleur, ...surcharge, ...vaccinCourt, ...alertesBande(bande)];
    return {
      ...ligne,
      // La bande reconstruite : l'écran Alertes de l'admin y lit le jour du
      // vaccin ou du pesage en retard, pour dire depuis quand ça dure.
      bande,
      alertes,
      niveau: niveauLePlusGrave([statutBande(bande), ...alertes.map((a) => a.niveau)]),
      // Lu par l'admin pour son bloc « Saisies manquantes aujourd'hui ».
      saisiesManquantes: bande.saisiesManquantes,
    };
  });
}

const ouvrierDe = (ligne) =>
  ligne.ouvrier_prenom
    ? { nom: ligne.ouvrier_prenom, telephone: ligne.ouvrier_telephone }
    : null;

// Toutes les alertes de la ferme, à plat, chacune avec son poulailler.
async function alertesDeLaFerme(proprietaireId) {
  const lignes = await chargerFerme(proprietaireId);

  // Pas de filtre ici : les alertes réservées à SEDAP ne sont tout
  // simplement pas construites pour cette vue (voir vueAdmin dans
  // charger()). Un seul mécanisme, un seul endroit où se tromper.
  return lignes.flatMap((ligne) =>
    ligne.alertes.map((alerte) => ({
      ...alerte,
      bandeId: ligne.bande_id,
      poulailler: { id: ligne.poulailler_id, nom: ligne.poulailler_nom },
      ouvrier: ouvrierDe(ligne),
    }))
  );
}

module.exports = {
  HEURE_LIMITE_SAISIE,
  chargerFerme,
  chargerToutesLesFermes,
  alertesDeLaFerme,
  ouvrierDe,
};
