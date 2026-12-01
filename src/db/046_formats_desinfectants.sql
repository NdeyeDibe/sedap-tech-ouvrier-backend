-- Les formats des désinfectants — demande Mengué, 29 nov. 2026.
--
-- CE QUI SE PASSAIT AVANT. « Détergent » et « Eau de javel » étaient une
-- ligne chacun, alors qu'ils s'achètent en cinq et quatre formats que
-- rien ne permet d'additionner : une bouteille d'un litre, un sachet et
-- un kilo de poudre pesée au marché ne sont pas la même chose, et leurs
-- prix n'ont aucun rapport. Le responsable qui recevait un sachet le
-- comptait comme une bouteille, et le stock devenait faux.
--
-- CE QUE FAIT CE FICHIER.
--   1. Il renomme les deux lignes existantes en leur format réel — le
--      grand modèle, celui qui était photographié au catalogue. Les
--      quantités déjà saisies restent donc sur la bonne ligne : elles
--      désignaient bien ce format-là.
--   2. Il crée les sept formats manquants à 0 sur tous les poulaillers
--      existants, comme 043 l'avait fait pour la catégorie.
--
-- Les unités viennent du terrain : ce qui se verse se compte en
-- bouteilles ou en sachets, ce qui se pèse au marché se compte en kilos.
--
-- Rejouable sans risque : le renommage est idempotent et ON CONFLICT
-- DO NOTHING écarte les doublons. Aucune quantité n'est touchée.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

UPDATE stock_produits
   SET nom = 'Détergent liquide, grand modèle'
 WHERE produit_id = 'desinfectant' AND variante_id = 'detergent';

UPDATE stock_produits
   SET nom = 'Eau de javel liquide, grand modèle'
 WHERE produit_id = 'desinfectant' AND variante_id = 'javel';

INSERT INTO stock_produits (poulailler_id, produit_id, variante_id, nom, unite, quantite)
SELECT pl.id, d.produit_id, d.variante_id, d.nom, d.unite, 0
  FROM poulaillers pl
  CROSS JOIN (VALUES
    ('desinfectant', 'detergent_pm',             'Détergent liquide, petit modèle',   'bouteilles'),
    ('desinfectant', 'detergent_sachet_liquide', 'Détergent liquide, sachet',         'sachets'),
    ('desinfectant', 'detergent_sachet_poudre',  'Détergent en poudre, sachet',       'sachets'),
    ('desinfectant', 'detergent_pesage',         'Détergent en poudre, au kilo',      'kg'),
    ('desinfectant', 'javel_pm',                 'Eau de javel liquide, petit modèle','bouteilles'),
    ('desinfectant', 'javel_sachet',             'Eau de javel, sachet',              'sachets'),
    ('desinfectant', 'javel_grain',              'Eau de javel en grains, au kilo',   'kg')
  ) AS d(produit_id, variante_id, nom, unite)
 WHERE pl.archive_le IS NULL
ON CONFLICT (poulailler_id, produit_id, variante_id) DO NOTHING;
