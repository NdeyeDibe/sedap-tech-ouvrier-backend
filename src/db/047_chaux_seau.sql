-- Le seau de chaux n'a pas de poids fixe — relevé par Ndeye,
-- 1er déc. 2026.
--
-- CE QUI SE PASSAIT AVANT. La ligne s'appelait « Chaux vive, seau
-- 10 kg » : le 10 kg venait de la photo d'exemple, pas du terrain. Un
-- responsable qui achetait un seau de 5 ou de 20 kg lisait « 10 kg » à
-- l'écran et croyait soit que l'application comptait pour lui, soit
-- qu'il ne pouvait pas déclarer le sien. C'est d'ailleurs ce nom qui
-- avait fait croire à un gramage imposé par défaut (29 nov. 2026).
--
-- CE QUE FAIT CE FICHIER. Il retire le poids du nom. La ligne compte
-- des seaux, sans rien préjuger de ce qu'ils pèsent ; qui veut suivre
-- des kilos a « Chaux vive en vrac », qui se saisit au kilo.
--
-- Rejouable sans risque, et aucune quantité n'est touchée.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

UPDATE stock_produits
   SET nom = 'Chaux vive en seau'
 WHERE produit_id = 'desinfectant' AND variante_id = 'chaux_seau';
