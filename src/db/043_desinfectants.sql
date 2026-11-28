-- Les désinfectants entrent au catalogue du stock — demande Mengué,
-- 28 nov. 2026.
--
-- CE QUI SE PASSAIT AVANT. Ils n'existaient pas comme catégorie : chaque
-- responsable les saisissait en « autre produit », donc sans photo, sans
-- unité fixe et sans regroupement. Trois fermes écrivaient « javel »,
-- « eau de javel » et « Javel 1L », et personne ne pouvait dire combien
-- il restait de chaux sur le parc.
--
-- CE QUE FAIT CE FICHIER. Il crée les sept lignes à 0 sur tous les
-- poulaillers EXISTANTS. Sans ça, seuls les poulaillers créés après ce
-- déploiement les auraient — creerStockInitial() ne tourne qu'à la
-- création — et la catégorie serait vide chez tous les clients actuels.
--
-- Les unités viennent du terrain, pas d'une convention : la chaux arrive
-- en vrac et se pèse, ou en seau de 10 kg et se compte. Virunet existe en
-- pot d'un kilo et en sachet de 50 g, comme les vitamines.
--
-- Rejouable sans risque : ON CONFLICT DO NOTHING écarte les doublons et
-- aucune quantité déjà saisie n'est touchée.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

INSERT INTO stock_produits (poulailler_id, produit_id, variante_id, nom, unite, quantite)
SELECT pl.id, d.produit_id, d.variante_id, d.nom, d.unite, 0
  FROM poulaillers pl
  CROSS JOIN (VALUES
    ('desinfectant', 'detergent',      'Détergent',              'bouteilles'),
    ('desinfectant', 'javel',          'Eau de javel',           'bouteilles'),
    ('desinfectant', 'chaux_vrac',     'Chaux vive en vrac',     'kg'),
    ('desinfectant', 'chaux_seau',     'Chaux vive, seau 10 kg', 'seaux'),
    ('desinfectant', 'virunet_pot',    'Virunet pot 1 kg',       'unités'),
    ('desinfectant', 'virunet_sachet', 'Virunet sachet 50 g',    'unités'),
    ('desinfectant', 'autre',          'Autre désinfectant',     'unités')
  ) AS d(produit_id, variante_id, nom, unite)
 WHERE pl.archive_le IS NULL
ON CONFLICT (poulailler_id, produit_id, variante_id) DO NOTHING;
