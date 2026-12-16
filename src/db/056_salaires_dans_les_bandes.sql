-- LES SALAIRES ENTRENT DANS LE BILAN DES BANDES
-- (Mengué, 16 déc. 2026)
--
-- « Même si c'est des salaires mensuels, à la fin de chaque bande on doit
-- déduire les salaires, comme on a fait avec les amortissements. Si la
-- bande dure 45 jours et qu'on paye l'ouvrier 60 000 par mois, la bande
-- doit porter 90 000. »
--
-- Les salaires étaient déjà saisis — Bilan financier › Charges mensuelles,
-- dans la table `personnel` — mais ils ne quittaient jamais le résumé
-- annuel. Le bénéfice d'une bande ignorait donc l'homme qui l'avait
-- élevée, alors que c'est souvent la deuxième dépense après l'aliment.
--
-- DEUX CAS, ET UN SEUL PRORATA.
--
-- Un ouvrier RATTACHÉ À UN POULAILLER ne pèse que sur les bandes de ce
-- poulailler : son salaire entier, au prorata des jours de la bande.
--
-- Un ouvrier de la FERME (gardien, manœuvre — aucun poulailler indiqué)
-- sert tout le monde : son salaire se divise entre les poulaillers de la
-- ferme, puis suit le même prorata. Même raisonnement que pour le
-- matériel, qui se partage entre les bandes de la ferme.
--
-- Seuls comptent les jours où la personne était EN POSTE : quelqu'un
-- embauché au milieu d'une bande n'en porte que la seconde moitié, et
-- celui qui est parti ne porte plus rien.

-- Le nombre de poulaillers s'ajoute au rythme de la ferme : c'est le
-- diviseur d'un salaire qui ne vise aucun poulailler en particulier.
-- Colonne AJOUTÉE en fin de vue — les existantes ne bougent pas, sans
-- quoi le remplacement serait refusé.
CREATE OR REPLACE VIEW rythme_fermes AS
SELECT f.id AS ferme_id,
       GREATEST(COALESCE(sum(pl.bandes_par_an), 0), 1) AS bandes_par_an,
       GREATEST(count(pl.id), 1) AS nb_poulaillers
  FROM fermes f
  LEFT JOIN poulaillers pl ON pl.ferme_id = f.id
 GROUP BY f.id;

-- Même vue qu'en 055, avec une cinquième branche. Les quatre premières
-- sont reprises telles quelles : une vue se remplace en entier.
CREATE OR REPLACE VIEW charges_bandes AS

-- MATÉRIEL : une part égale, sur les N premières bandes de la ferme qui
-- suivent l'achat.
SELECT b.id AS bande_id,
       'investissement'::text AS origine,
       i.id AS source_id,
       i.type,
       i.nom,
       round(i.cout / (i.duree_annees * r.bandes_par_an)::numeric) AS montant
  FROM investissements i
  JOIN rythme_fermes r ON r.ferme_id = i.ferme_id
  JOIN poulaillers pl ON pl.ferme_id = i.ferme_id
  JOIN bandes b ON b.poulailler_id = pl.id AND b.date_debut::date >= i.date_achat
 WHERE i.type = 'materiel'
   AND (SELECT count(*)
          FROM bandes b2
          JOIN poulaillers pl2 ON pl2.id = b2.poulailler_id
         WHERE pl2.ferme_id = i.ferme_id
           AND b2.date_debut::date >= i.date_achat
           AND b2.date_debut <= b.date_debut) <= (i.duree_annees * r.bandes_par_an)

UNION ALL

-- BÂTIMENT : le mensuel, au prorata des jours de la bande.
SELECT b.id,
       'investissement'::text,
       i.id,
       i.type,
       i.nom,
       round(
         (i.cout / (i.duree_annees * 12)::numeric)
           * ((COALESCE(b.date_fin, now())::date - b.date_debut::date + 1) / 30.0)
       )
  FROM investissements i
  JOIN poulaillers pl ON pl.ferme_id = i.ferme_id
  JOIN bandes b
    ON b.poulailler_id = pl.id
   AND b.date_debut::date >= i.date_achat
   AND b.date_debut::date < (i.date_achat + (i.duree_annees || ' years')::interval)
 WHERE i.type = 'batiment'

UNION ALL

-- LOCATION mensuelle : même prorata que le bâtiment.
SELECT b.id,
       'location'::text,
       l.id,
       'location'::text,
       l.nom,
       round(
         l.montant * ((COALESCE(b.date_fin, now())::date - b.date_debut::date + 1) / 30.0)
       )
  FROM locations l
  JOIN poulaillers pl ON pl.ferme_id = l.ferme_id
  JOIN bandes b
    ON b.poulailler_id = pl.id
   AND b.date_debut::date >= l.debut
   AND (l.fin IS NULL OR b.date_debut::date <= l.fin)
 WHERE l.mode = 'mensuel'

UNION ALL

-- LOCATION à la bande : le montant, une fois, tel quel.
SELECT b.id,
       'location'::text,
       l.id,
       'location'::text,
       l.nom,
       round(l.montant)
  FROM locations l
  JOIN poulaillers pl ON pl.ferme_id = l.ferme_id
  JOIN bandes b
    ON b.poulailler_id = pl.id
   AND b.date_debut::date >= l.debut
   AND (l.fin IS NULL OR b.date_debut::date <= l.fin)
 WHERE l.mode = 'par_bande'

UNION ALL

-- SALAIRES : le mensuel au prorata des jours EN POSTE pendant la bande,
-- divisé entre les poulaillers quand la personne sert toute la ferme.
SELECT b.id,
       'salaire'::text,
       pe.id,
       'salaire'::text,
       pe.prenom::varchar(150),
       round(
         (pe.salaire::numeric / CASE WHEN pe.poulailler_id IS NULL
                                     THEN r.nb_poulaillers ELSE 1 END)
           * (
               LEAST(
                 COALESCE(b.date_fin, now())::date,
                 COALESCE(pe.fin_fonction, 'infinity'::date)
               )
               - GREATEST(b.date_debut::date, pe.prise_fonction)
               + 1
             ) / 30.0
       )
  FROM personnel pe
  JOIN rythme_fermes r ON r.ferme_id = pe.ferme_id
  JOIN poulaillers pl
    ON pl.ferme_id = pe.ferme_id
   AND (pe.poulailler_id IS NULL OR pl.id = pe.poulailler_id)
  JOIN bandes b ON b.poulailler_id = pl.id
 WHERE pe.salaire IS NOT NULL
   AND pe.salaire > 0
   -- Les deux périodes doivent se chevaucher, sinon la personne n'était
   -- pas là : un salaire négatif n'aurait aucun sens.
   AND pe.prise_fonction <= COALESCE(b.date_fin, now())::date
   AND COALESCE(pe.fin_fonction, 'infinity'::date) >= b.date_debut::date;
