-- L'anticoccidien se vend en pot et en sachet — photos Ndeye,
-- 1er déc. 2026.
--
-- CE QUI SE PASSAIT AVANT. 049 avait créé « au kilo », en comptant des
-- kilos : on avait compris que le produit se pesait au marché. Les
-- photos montrent l'inverse — c'est un pot d'un kilo et un sachet de
-- 100 g, fermés, exactement comme les vitamines et l'antistress. Compté
-- en kilos, un pot entamé serait devenu un nombre à virgule que
-- personne ne sait tenir à jour.
--
-- CE QUE FAIT CE FICHIER. Il remplace le format « au kilo » par le
-- pot, et aligne les deux lignes sur les autres médicaments : on compte
-- des contenants, le responsable donne le prix d'UN contenant, et le
-- serveur fait le reste.
--
-- Aucune quantité n'est perdue : ces lignes viennent d'être créées à 0
-- par 049, et la mise à jour conserve de toute façon la quantité.
--
-- Rejouable sans risque.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

UPDATE stock_produits
   SET variante_id = 'pot', nom = 'Pot 1 kg', unite = 'unités'
 WHERE produit_id = 'anticoccidien' AND variante_id = 'kg';

UPDATE stock_produits
   SET nom = 'Sachet 100 g', unite = 'unités'
 WHERE produit_id = 'anticoccidien' AND variante_id = 'sachet';
