-- LE TRAITEMENT DURE PLUSIEURS JOURS, ET LE POT AUSSI
-- (Mengué, 12 déc. 2026)
--
-- Deux malentendus corrigés d'un coup, parce qu'ils n'en font qu'un.
--
-- 1. « Vitamine / Antistress, J1 à J5 » n'était pas une fenêtre dans
--    laquelle choisir un jour : c'est un traitement de CINQ jours. Le
--    responsable en donne parfois trois, parfois quatre — l'essentiel
--    est de savoir lesquels. L'acte disparaissait pourtant de son écran
--    dès la première déclaration, et plus rien n'était noté ensuite.
--
-- 2. Les vitamines et l'antistress se vendent en pots d'un kilo et en
--    sachets. Sur cinq jours on entame un pot sans le finir, et personne
--    ne sait dire combien de grammes il a versé. On lui demandait
--    pourtant une quantité : d'où les chiffres faux dans le stock.
--
-- La réponse tient en un objet : le POT ENTAMÉ. Un pot est soit fermé
-- dans le stock, soit entamé, soit fini. Le responsable ne répond qu'à
-- une question, au moment où il a le pot dans les mains : « tu utilises
-- celui qui est entamé, ou tu en ouvres un nouveau ? ». Le pot sort du
-- stock en entier le jour où il est ouvert, et il est imputé à la bande
-- qui l'a ouvert. Aucun gramme n'est demandé à personne.
--
-- Et l'erreur se corrige d'elle-même : s'il a vidé le pot sans le dire,
-- il ouvrira un nouveau pot au traitement suivant, et la plateforme
-- comprendra à ce moment que l'ancien était fini.

-- Un seul pot entamé à la fois par produit et par poulailler : c'est
-- toute la simplicité du modèle. Deux pots entamés du même produit
-- ramèneraient la question des grammes.
CREATE TABLE IF NOT EXISTS pots_entames (
  id SERIAL PRIMARY KEY,
  -- Le produit, au catalogue ou acheté par le responsable (exactement
  -- un des deux, comme partout ailleurs).
  stock_produit_id INT REFERENCES stock_produits(id) ON DELETE CASCADE,
  stock_autre_produit_id INT REFERENCES stock_autres_produits(id) ON DELETE CASCADE,
  -- La bande qui l'a ouvert : c'est elle qui le paie, en entier.
  bande_id INT NOT NULL REFERENCES bandes(id) ON DELETE CASCADE,
  ouvert_le DATE NOT NULL DEFAULT CURRENT_DATE,
  ferme_le DATE,
  CONSTRAINT pot_un_seul_type_de_produit CHECK (
    (stock_produit_id IS NOT NULL AND stock_autre_produit_id IS NULL) OR
    (stock_produit_id IS NULL AND stock_autre_produit_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS pot_entame_un_par_produit
  ON pots_entames (stock_produit_id)
  WHERE ferme_le IS NULL AND stock_produit_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS pot_entame_un_par_autre_produit
  ON pots_entames (stock_autre_produit_id)
  WHERE ferme_le IS NULL AND stock_autre_produit_id IS NOT NULL;

-- La vue du programme apprend à compter les jours.
--
-- Au passage, un défaut qui ne se voyait pas tant qu'un traitement ne se
-- déclarait qu'une fois : la jointure sur `vaccinations` renvoyait UNE
-- LIGNE PAR DÉCLARATION. Un traitement donné cinq jours de suite serait
-- apparu cinq fois dans le programme. L'agrégat ci-dessous rend une
-- ligne par acte, quel que soit le nombre de jours déclarés.
CREATE OR REPLACE VIEW programme_bandes AS
SELECT b.id AS bande_id,
       pa.ordre,
       pa.nom,
       pa.type,
       pa.jour_debut,
       pa.jour_fin,
       pa.produits,
       pa.administration,
       pa.poids_min_g,
       pa.poids_max_g,
       b.date_debut::date + pa.jour_debut - 1 AS date_prevue,
       b.date_debut::date + COALESCE(pa.jour_fin, pa.jour_debut) - 1 AS date_limite,
       CASE pa.type
         WHEN 'pesage' THEN pe.id IS NOT NULL
         ELSE v.existe OR t.date_saisie IS NOT NULL
       END AS confirme,
       CASE pa.type
         WHEN 'pesage' THEN pe.date_saisie
         ELSE COALESCE(v.date_saisie, t.date_saisie)
       END AS date_faite,
       (CASE pa.type
          WHEN 'pesage' THEN pe.id IS NULL
          ELSE NOT v.existe AND t.date_saisie IS NULL
        END
        AND (b.date_debut::date + COALESCE(pa.jour_fin, pa.jour_debut) - 1) < CURRENT_DATE) AS en_retard,
       pe.poids_g AS poids_mesure_g,
       pe.dans_fourchette,
       -- Les jours où l'acte a réellement été fait. Pour un vaccin il y
       -- en a un ; pour une vitamine de cinq jours, autant que de jours
       -- donnés — et c'est précisément ce que SEDAP veut lire.
       v.jours AS jours_faits
  FROM bandes b
  JOIN programme_actes_bande pa ON pa.bande_id = b.id
  -- Jusqu'où cet acte peut-il encore être confirmé.
  LEFT JOIN LATERAL (
    SELECT COALESCE(
             (SELECT min(pa2.jour_debut) - 1
                FROM programme_actes_bande pa2
               WHERE pa2.bande_id = pa.bande_id
                 AND lower(pa2.nom) = lower(pa.nom)
                 AND pa2.jour_debut > pa.jour_debut),
             2147483647
           ) AS jour_butoir
  ) f ON true
  -- Les déclarations de cet acte : vaccin, vitamine ou antistress.
  LEFT JOIN LATERAL (
    SELECT count(*) > 0 AS existe,
           min(v2.date_saisie) AS date_saisie,
           array_agg(v2.jour_bande ORDER BY v2.jour_bande) AS jours
      FROM vaccinations v2
     WHERE pa.type <> 'pesage'
       AND v2.bande_id = b.id
       AND lower(v2.vaccin_nom) = lower(pa.nom)
       AND v2.jour_bande >= pa.jour_debut
       AND v2.jour_bande <= f.jour_butoir
  ) v ON true
  LEFT JOIN pesages pe
    ON pa.type = 'pesage' AND pe.bande_id = b.id AND pe.jour_bande = pa.jour_debut
  -- Le produit sorti du stock pendant la période. Conservé pour les
  -- traitements déjà déclarés ainsi avant ce changement : les retirer
  -- ferait repasser en rouge des actes réellement faits.
  LEFT JOIN LATERAL (
    SELECT min(pu.date_saisie) AS date_saisie
      FROM produits_utilises pu
      LEFT JOIN stock_produits sp        ON sp.id = pu.stock_produit_id
      LEFT JOIN stock_autres_produits sa ON sa.id = pu.stock_autre_produit_id
     WHERE pu.bande_id = b.id
       AND (pu.date_saisie - b.date_debut::date + 1)
             BETWEEN pa.jour_debut AND f.jour_butoir
       AND (
         EXISTS (
           SELECT 1 FROM unnest(pa.produits) AS marque
            WHERE COALESCE(sp.nom, sa.nom) ILIKE '%' || marque || '%'
         )
         OR (sp.produit_id = 'vitamines'  AND pa.nom ILIKE '%vitamine%')
         OR (sp.produit_id = 'antistress' AND pa.nom ILIKE '%antistress%')
       )
  ) t ON pa.type = 'traitement';
