-- La pesée devient un échantillon, pas une moyenne — décision Mengué,
-- 9 déc. 2026.
--
-- CE QUI SE PASSAIT AVANT. Le responsable pesait quelques sujets, faisait
-- la moyenne de tête ou sur un bout de papier, et saisissait ce seul
-- nombre. Une erreur de calcul passait inaperçue, et elle se propageait :
-- le poids moyen nourrit l'indice de conversion, qui décide de la couleur
-- affichée à SEDAP et au propriétaire.
--
-- CE QUE FAIT CE FICHIER.
--
--   1. pesees_individuelles — un poids par ligne. Le responsable saisit
--      chaque sujet pesé ; la plateforme calcule la moyenne. Garder le
--      détail permettra aussi de voir si une bande est hétérogène, et de
--      corriger un poids faux sans tout refaire.
--
--   2. echantillon_pesee — combien de sujets peser, selon la taille de la
--      bande. Les trois lignes viennent de Mengué ; ce sont des MINIMUMS,
--      le responsable peut en peser davantage. En base et non en dur,
--      parce que ces seuils sont une règle de métier qui bougera.
--
--   3. Le calendrier des pesées passe de cinq jours à dix-huit : J1, J4,
--      J7, J11, J14, J18, J21, J25, J28, J32, J35, J39, J42, puis deux
--      par semaine jusqu'à J60. Les pesées existantes gardent leur
--      fourchette de poids ; les nouvelles n'en ont pas encore — Mengué
--      doit les fournir — et l'écran les affichera sans poids attendu.
--
--   4. Les bandes DÉJÀ EN COURS reçoivent les nouveaux jours qui sont
--      encore devant elles. Ajouter J4 à une bande au J30 ne ferait
--      qu'afficher un acte en retard que personne ne peut plus faire.
--
-- LE POIDS MOYEN RESTE UN ENTIER. La vue programme_bandes s'appuie sur
-- cette colonne, et la passer en décimal obligerait à la démonter puis
-- la reconstruire ici. La moyenne est donc arrondie au gramme : un demi
-- gramme sur 1 800 ne déplace l'indice d'aucun centième, et les poids
-- individuels restent en base pour qui voudra la valeur exacte.
--
-- « Dans la fourchette » devient en revanche nullable, puisque huit des
-- nouveaux jours n'ont pas encore de poids attendu.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

ALTER TABLE pesages ALTER COLUMN dans_fourchette DROP NOT NULL;

CREATE TABLE IF NOT EXISTS pesees_individuelles (
  id         serial       PRIMARY KEY,
  bande_id   integer      NOT NULL REFERENCES bandes(id) ON DELETE CASCADE,
  jour_bande integer      NOT NULL,
  -- L'ordre de saisie : « poids 12 sur 50 ». Il sert aussi à retirer la
  -- bonne ligne quand le responsable se trompe.
  rang       integer      NOT NULL,
  poids_g    numeric(7,1) NOT NULL CHECK (poids_g > 0),
  cree_le    timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (bande_id, jour_bande, rang)
);

CREATE INDEX IF NOT EXISTS pesees_individuelles_bande_jour
  ON pesees_individuelles (bande_id, jour_bande);

-- Combien de sujets peser. « minimum » est le nombre en dessous duquel
-- la pesée ne peut pas être validée ; « conseille » est la borne haute
-- que Mengué donne pour les petites bandes (40 à 50).
CREATE TABLE IF NOT EXISTS echantillon_pesee (
  effectif_min integer PRIMARY KEY,
  effectif_max integer,
  minimum      integer NOT NULL CHECK (minimum > 0),
  conseille    integer
);

INSERT INTO echantillon_pesee (effectif_min, effectif_max, minimum, conseille) VALUES
  (1,    1999, 40,  50),
  (2000, 4999, 60,  NULL),
  (5000, 9999, 100, NULL)
ON CONFLICT (effectif_min) DO NOTHING;

-- LE NUMÉRO D'ORDRE N'EST QU'UN RANG D'AFFICHAGE, et il doit rester
-- continu : c'est lui qui classe le programme à l'écran du responsable
-- comme à celui de SEDAP. Rien d'autre ne s'y accroche — une pesée se
-- rattache à son acte par le JOUR (`pesages.jour_bande`), un vaccin par
-- son nom. On peut donc renuméroter sans rien perdre de l'historique.
--
-- Les nouveaux actes prennent d'abord un numéro libre, au-delà du
-- dernier existant ; tout est reclassé ensuite dans l'ordre du
-- calendrier. Leur donner directement « 100 + jour » cassait : la
-- migration 011 avait déjà numéroté les anciens pesages 101 à 105, et
-- le J4 serait tombé sur le 104 du J28 (clé en double sur
-- programme_actes_bande, migration refusée, API qui ne démarre plus).

INSERT INTO programme_sanitaire (ordre, nom, type, jour_debut)
SELECT (SELECT coalesce(max(ordre), 0) FROM programme_sanitaire)
         + row_number() OVER (ORDER BY j.jour),
       'Pesage', 'pesage', j.jour
  FROM (VALUES (1), (4), (11), (18), (25), (32), (39), (42),
               (46), (49), (53), (56), (60)) AS j(jour)
 WHERE NOT EXISTS (
         SELECT 1 FROM programme_sanitaire ps
          WHERE ps.type = 'pesage' AND ps.jour_debut = j.jour
       );

-- Les bandes en cours : seulement les jours encore à venir. Ajouter J4 à
-- une bande au J30 ne ferait qu'afficher un acte en retard que personne
-- ne peut plus faire.
INSERT INTO programme_actes_bande
  (bande_id, ordre, nom, type, jour_debut, jour_fin, produits, administration, poids_min_g, poids_max_g)
SELECT b.id,
       (SELECT coalesce(max(pa.ordre), 0)
          FROM programme_actes_bande pa WHERE pa.bande_id = b.id)
         + row_number() OVER (PARTITION BY b.id ORDER BY ps.jour_debut),
       ps.nom, ps.type, ps.jour_debut, ps.jour_fin,
       ps.produits, ps.administration, ps.poids_min_g, ps.poids_max_g
  FROM bandes b
  CROSS JOIN programme_sanitaire ps
 WHERE b.statut = 'en_cours'
   AND ps.type = 'pesage'
   AND ps.jour_debut > (current_date - b.date_debut::date + 1)
   AND NOT EXISTS (
         SELECT 1 FROM programme_actes_bande pa
          WHERE pa.bande_id = b.id
            AND pa.type = 'pesage'
            AND pa.jour_debut = ps.jour_debut
       );

-- Reclassement, même règle que l'écran « programme » de SEDAP
-- (adminProgrammeController.reordonner) : jour, puis type, puis nom.
--
-- En deux passes dans les deux tables : l'unicité du numéro interdit de
-- croiser deux valeurs en une seule mise à jour, le décalage de 1000
-- libère la plage basse le temps de l'opération.
WITH classe AS (
  SELECT id, row_number() OVER (ORDER BY jour_debut, type, nom) AS rang
    FROM programme_sanitaire
)
UPDATE programme_sanitaire ps
   SET ordre = classe.rang + 1000
  FROM classe WHERE classe.id = ps.id;

UPDATE programme_sanitaire SET ordre = ordre - 1000;

WITH classe AS (
  SELECT bande_id, ordre,
         row_number() OVER (PARTITION BY bande_id
                                ORDER BY jour_debut, type, nom) AS rang
    FROM programme_actes_bande
)
UPDATE programme_actes_bande pa
   SET ordre = classe.rang + 1000
  FROM classe
 WHERE classe.bande_id = pa.bande_id AND classe.ordre = pa.ordre;

UPDATE programme_actes_bande SET ordre = ordre - 1000;
