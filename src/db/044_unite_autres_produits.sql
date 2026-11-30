-- Une unité sur les « autres produits » — demande Mengué, 29 nov. 2026.
--
-- CE QUI SE PASSAIT AVANT. Le responsable donnait un nom et une quantité,
-- rien d'autre. Sa ligne s'affichait « Caltiara · 1 unités » chez le
-- propriétaire comme chez SEDAP : personne ne pouvait dire s'il s'agissait
-- d'un litre, d'un kilo ou d'un sachet. Et donc personne ne pouvait
-- chiffrer la ligne sans appeler la ferme.
--
-- Les produits du catalogue, eux, portent leur unité depuis toujours
-- (stock_produits.unite). Celle-ci manquait seulement à la voie libre.
--
-- NULLABLE, et c'est voulu : les lignes déjà saisies n'ont pas d'unité et
-- personne ne peut la deviner à leur place. Elles continueront d'afficher
-- « unités », comme aujourd'hui, jusqu'à ce que quelqu'un les corrige.
-- Mettre 'unité' partout d'office aurait transformé une inconnue en
-- affirmation fausse.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

ALTER TABLE stock_autres_produits
  ADD COLUMN IF NOT EXISTS unite text;

COMMENT ON COLUMN stock_autres_produits.unite IS
  'Unité choisie par le responsable à la réception (ml, l, kg, g, sachet, unite). NULL pour les lignes saisies avant novembre 2026.';

-- La vue des réceptions transporte désormais cette unité.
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
         -- L'unité choisie par le responsable, écrite comme elle se lit.
         -- Toute la chaîne — réceptions de SEDAP, « À chiffrer » du
         -- propriétaire, dépenses de la bande — la reçoit ainsi sans
         -- avoir à la traduire chacun de son côté.
         CASE sap.unite
           WHEN 'ml'      THEN 'ml'
           WHEN 'l'       THEN 'L'
           WHEN 'kg'      THEN 'kg'
           WHEN 'g'       THEN 'g'
           WHEN 'sachet'  THEN 'sachets'
           WHEN 'unite'   THEN 'unités'
           -- Les lignes d'avant novembre 2026 n'ont pas d'unité : elles
           -- gardent le mot qu'elles ont toujours affiché.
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
