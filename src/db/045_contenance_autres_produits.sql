-- La contenance d'un « autre produit » — faille relevée par Ndeye le
-- 30 nov. 2026, le jour même où l'unité est arrivée.
--
-- CE QUI N'ALLAIT PAS. Donner une unité au responsable sans lui donner où
-- mettre la contenance l'invitait à la mettre dans la quantité. Il achète
-- UNE bouteille de 500 ml à 2 000 F, il tape « 500 » et choisit « ml » —
-- et la dépense de la bande devient 500 × 2 000, soit un million de
-- francs pour une bouteille.
--
-- LA RÈGLE DE LA MAISON, qu'il fallait suivre ici aussi : le responsable
-- COMPTE DES CONTENANTS et donne le prix d'UN contenant. C'est déjà ainsi
-- pour les flacons de vaccin — le serveur divise le prix du flacon par le
-- nombre de doses — et pour les sacs d'aliment. Les autres produits
-- étaient la seule voie où la quantité pouvait être une mesure.
--
-- APRÈS. `quantite` compte les contenants, `contenance` dit ce que
-- chacun contient, `unite` dans quoi. Une bouteille de 500 ml se saisit
-- 1 / 500 / ml, et la dépense vaut 1 × 2 000. Aucune division nulle part,
-- donc aucun arrondi et aucune erreur de facteur.
--
-- NULLABLE : un sachet ou une unité n'ont pas de contenance, et les
-- lignes d'avant ne peuvent pas en inventer une. Elles s'affichent comme
-- avant jusqu'à ce que SEDAP les corrige.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

ALTER TABLE stock_autres_produits
  ADD COLUMN IF NOT EXISTS contenance numeric(10, 2);

COMMENT ON COLUMN stock_autres_produits.contenance IS
  'Ce que contient UN contenant (500 pour une bouteille de 500 ml). NULL pour un sachet, une unité, ou une ligne saisie avant décembre 2026.';

-- La vue des réceptions compose le libellé une fois pour toutes, pour que
-- SEDAP, le propriétaire et les dépenses lisent le même mot.
CREATE OR REPLACE VIEW receptions_ferme AS
  SELECT 'produit'::text AS origine,
         sr.id,
         sp.poulailler_id,
         sp.produit_id AS poste,
         sp.nom,
         sp.unite,
         sr.quantite_recue AS quantite,
         sr.prix_unitaire,
         sr.provenance,
         sr.date_reception,
         sr.source,
         (SELECT b.id FROM bandes b
           WHERE b.poulailler_id = sp.poulailler_id
             AND sr.date_reception >= b.date_debut
             AND (b.date_fin IS NULL OR sr.date_reception <= b.date_fin)
           ORDER BY b.date_debut DESC LIMIT 1) AS bande_id,
         NULL::text AS photo_url
    FROM stock_receptions sr
    JOIN stock_produits sp ON sp.id = sr.stock_produit_id
  UNION ALL
  SELECT 'autre'::text AS origine,
         sap.id,
         sap.poulailler_id,
         'autres'::character varying AS poste,
         sap.nom,
         -- « 3 × 500 ml » quand la contenance est connue, « 3 sachets »
         -- sinon. Le « × » dit que la quantité compte des contenants et
         -- non des millilitres : c'est toute la correction.
         CASE
           WHEN sap.contenance IS NOT NULL AND sap.unite IS NOT NULL
             THEN '× ' || trim(trailing '.' from trim(trailing '0' from sap.contenance::text)) || ' ' ||
                  CASE sap.unite
                    WHEN 'ml' THEN 'ml'
                    WHEN 'l'  THEN 'L'
                    WHEN 'kg' THEN 'kg'
                    WHEN 'g'  THEN 'g'
                    ELSE sap.unite
                  END
           WHEN sap.unite = 'sachet' THEN 'sachets'
           WHEN sap.unite = 'unite'  THEN 'unités'
           WHEN sap.unite = 'ml'     THEN 'ml'
           WHEN sap.unite = 'l'      THEN 'L'
           WHEN sap.unite = 'kg'     THEN 'kg'
           WHEN sap.unite = 'g'      THEN 'g'
           -- Les lignes d'avant novembre 2026 gardent le mot qu'elles ont
           -- toujours affiché.
           ELSE 'unités'
         END::character varying AS unite,
         sap.quantite_recue AS quantite,
         sap.prix_unitaire,
         NULL::character varying AS provenance,
         sap.date_reception,
         sap.source,
         (SELECT b.id FROM bandes b
           WHERE b.poulailler_id = sap.poulailler_id
             AND sap.date_reception >= b.date_debut
             AND (b.date_fin IS NULL OR sap.date_reception <= b.date_fin)
           ORDER BY b.date_debut DESC LIMIT 1) AS bande_id,
         sap.photo_url
    FROM stock_autres_produits sap
  UNION ALL
  SELECT 'poussins'::text AS origine,
         b.id,
         b.poulailler_id,
         'poussins'::character varying AS poste,
         'Poussins'::character varying AS nom,
         'sujets'::character varying AS unite,
         COALESCE(b.poussins_commandes, b.poussins_recus)::numeric(10, 2) AS quantite,
         b.prix_unitaire_poussin AS prix_unitaire,
         b.provenance,
         b.date_debut AS date_reception,
         b.poussins_paye_par AS source,
         b.id AS bande_id,
         NULL::text AS photo_url
    FROM bandes b;
