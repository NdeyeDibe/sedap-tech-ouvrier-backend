-- L'anticoccidien entre au catalogue — demande Mengué, 29 nov. 2026.
--
-- CE QUI SE PASSAIT AVANT. La coccidiose se traite sur presque toutes
-- les bandes, mais le produit n'existait pas dans la liste : il était
-- saisi en « autre produit », sous un nom différent à chaque ferme.
-- Impossible d'en suivre la consommation, ni d'en comparer le prix
-- d'une bande à l'autre.
--
-- CE QUE FAIT CE FICHIER. Il crée les deux formats, à 0, sur tous les
-- poulaillers existants : le sachet et le kilo pesé au marché. Deux
-- lignes et non une, parce qu'un sachet et un kilo n'ont ni le même
-- prix ni la même unité — c'est la règle qu'on applique partout
-- depuis les désinfectants.
--
-- Les dépenses suivent toutes seules : la vue des dépenses prend le
-- produit comme poste, « anticoccidien » apparaîtra donc au bilan sans
-- autre changement.
--
-- Rejouable sans risque : ON CONFLICT DO NOTHING écarte les doublons.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

INSERT INTO stock_produits (poulailler_id, produit_id, variante_id, nom, unite, quantite)
SELECT pl.id, a.produit_id, a.variante_id, a.nom, a.unite, 0
  FROM poulaillers pl
  CROSS JOIN (VALUES
    ('anticoccidien', 'sachet', 'Anticoccidien en sachet', 'sachets'),
    ('anticoccidien', 'kg',     'Anticoccidien au kilo',   'kg')
  ) AS a(produit_id, variante_id, nom, unite)
 WHERE pl.archive_le IS NULL
ON CONFLICT (poulailler_id, produit_id, variante_id) DO NOTHING;
