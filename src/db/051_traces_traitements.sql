-- Les traitements déjà déclarés n'ont laissé aucune trace de sortie —
-- relevé par Mengué, 29 nov. 2026.
--
-- CE QUI SE PASSAIT. Depuis l'arrivée de l'écran « Traitement »
-- (migration 041, 14 nov. 2026), déclarer une vitamine ou un antistress
-- retirait bien la quantité du stock, mais n'écrivait rien dans
-- produits_utilises. Le vaccin, lui, le faisait depuis toujours.
-- Conséquence : sur la fiche de la bande, le panneau « Produits
-- utilisés » ne montrait pas l'antistress donné. Le stock avait baissé,
-- et rien n'expliquait pourquoi.
--
-- CE QUE FAIT CE FICHIER. Il crée la ligne manquante pour chaque
-- traitement déjà déclaré. Ni le stock ni les dépenses ne bougent : la
-- déduction a déjà eu lieu, on ne fait qu'écrire ce qui aurait dû
-- l'être.
--
-- COMMENT ON DISTINGUE un traitement d'un vaccin : le vaccin renseigne
-- doses_utilisees, le traitement quantite_utilisee. On ne touche donc
-- qu'aux lignes qui portent quantite_utilisee.
--
-- ET COMMENT ON ÉVITE LES DOUBLONS : le NOT EXISTS écarte toute
-- déclaration qui aurait déjà sa ligne — même bande, même produit, même
-- quantité, même jour. Une seconde exécution n'ajoute donc rien.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

INSERT INTO produits_utilises (bande_id, stock_produit_id, stock_autre_produit_id, quantite, date_saisie)
SELECT v.bande_id, v.stock_produit_id, v.stock_autre_produit_id, v.quantite_utilisee, v.date_saisie
  FROM vaccinations v
 WHERE v.quantite_utilisee IS NOT NULL
   AND v.quantite_utilisee > 0
   AND (v.stock_produit_id IS NOT NULL OR v.stock_autre_produit_id IS NOT NULL)
   AND NOT EXISTS (
         SELECT 1 FROM produits_utilises pu
          WHERE pu.bande_id = v.bande_id
            AND pu.date_saisie = v.date_saisie
            AND pu.quantite = v.quantite_utilisee
            AND pu.stock_produit_id IS NOT DISTINCT FROM v.stock_produit_id
            AND pu.stock_autre_produit_id IS NOT DISTINCT FROM v.stock_autre_produit_id
       );
