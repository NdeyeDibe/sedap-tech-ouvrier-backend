-- « Autre désinfectant » devient un vrai produit — demande Mengué,
-- 29 nov. 2026, arbitré avec Ndeye le 1er déc.
--
-- CE QUI SE PASSAIT AVANT. « Autre désinfectant » était une ligne de
-- catalogue comme les autres : elle comptait des « unités », sans nom,
-- sans photo et sans format. Trois produits différents — un bidon de
-- 5 L, un sachet, un pot — tombaient sur la même ligne, et le
-- propriétaire lisait « Autre désinfectant · 3 unités » sans pouvoir
-- dire ce qu'il avait payé. C'est exactement le désordre que la
-- catégorie Désinfectants avait été créée pour supprimer.
--
-- CE QUE FAIT CE FICHIER. Il ajoute une catégorie aux « autres
-- produits », la table qui porte déjà le nom libre, la photo, le format
-- et le prix. Un désinfectant hors catalogue s'y saisit donc comme un
-- médicament hors catalogue, mais reste rangé avec les désinfectants :
-- les deux écrans ne se mélangent pas.
--
-- Les lignes existantes sont toutes des médicaments — c'était le seul
-- écran qui alimentait cette table — d'où la valeur par défaut.
--
-- L'ancienne ligne de catalogue « autre » n'est pas supprimée : si une
-- ferme y a déjà déclaré quelque chose, la quantité et son historique
-- restent lisibles chez SEDAP. Elle n'est simplement plus proposée à la
-- saisie.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

ALTER TABLE stock_autres_produits
  ADD COLUMN IF NOT EXISTS categorie text NOT NULL DEFAULT 'medicament';

ALTER TABLE stock_autres_produits
  DROP CONSTRAINT IF EXISTS autre_categorie_connue;

ALTER TABLE stock_autres_produits
  ADD CONSTRAINT autre_categorie_connue
  CHECK (categorie IN ('medicament', 'desinfectant'));
