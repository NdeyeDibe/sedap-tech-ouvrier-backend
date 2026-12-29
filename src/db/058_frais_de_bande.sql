-- LES AUTRES DÉPENSES : DÉPLUMAGE, GLACE, TRANSPORT, EMBALLAGE
-- (Mengué et Ndeye, 29 déc. 2026)
--
-- « Sur l'interface ouvrier, nous avions aussi oublié les autres
-- charges : le conditionnement, le déplumage, l'emballage par sachet,
-- la glace, le transport. »
--
-- Ces dépenses-là appartiennent à UNE BANDE, pas au mois : on déplume
-- les poulets qu'on vend, on paie la glace pour les transporter. Les
-- laisser au niveau de la ferme, comme les frais existants, les aurait
-- fait disparaître du bilan de la bande qui les a engendrées — celui
-- qu'on regarde pour savoir si le cycle a été rentable.
--
-- La table `frais` sert déjà aux dépenses de ferme (eau, électricité,
-- gardiennage) : elle gagne un rattachement FACULTATIF à une bande
-- plutôt qu'une table jumelle. Deux tables pour la même chose finissent
-- toujours par diverger, et il faudrait additionner les deux partout.

ALTER TABLE frais
  ADD COLUMN IF NOT EXISTS bande_id integer REFERENCES bandes(id) ON DELETE SET NULL;

-- La catégorie vient du catalogue de l'application (deplumage, glace,
-- transport…). Elle reste libre : une dépense tapée à la main n'en a
-- pas, et c'est très bien.
ALTER TABLE frais
  ADD COLUMN IF NOT EXISTS categorie varchar(40);

-- Le responsable peut maintenant saisir, lui aussi. `saisi_par` ne
-- pouvait désigner qu'un propriétaire : on ajoute sa colonne à lui
-- plutôt que d'y mettre un identifiant d'ouvrier, qui aurait pointé
-- vers le mauvais compte à la première relecture.
ALTER TABLE frais
  ADD COLUMN IF NOT EXISTS saisi_par_ouvrier_id integer REFERENCES ouvriers(id);

ALTER TABLE frais ALTER COLUMN saisi_par DROP NOT NULL;

-- Une dépense a toujours un auteur, propriétaire ou responsable.
ALTER TABLE frais DROP CONSTRAINT IF EXISTS frais_un_auteur;
ALTER TABLE frais ADD CONSTRAINT frais_un_auteur
  CHECK (saisi_par IS NOT NULL OR saisi_par_ouvrier_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS frais_bande ON frais (bande_id) WHERE bande_id IS NOT NULL;

-- Une sixième branche à `charges_bandes` : les frais rattachés à une
-- bande la chargent en entier, sans prorata. Ce ne sont pas des
-- charges étalées comme un loyer, mais des dépenses engagées POUR
-- cette bande-là, le jour où on les a faites.
CREATE OR REPLACE VIEW charges_bandes AS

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
   AND pe.prise_fonction <= COALESCE(b.date_fin, now())::date
   AND COALESCE(pe.fin_fonction, 'infinity'::date) >= b.date_debut::date

UNION ALL

-- LES FRAIS DE LA BANDE : déplumage, glace, transport, emballage.
SELECT f.bande_id,
       'frais'::text,
       f.id,
       coalesce(f.categorie, 'autre')::text,
       f.description::varchar(150),
       f.montant::numeric
  FROM frais f
 WHERE f.bande_id IS NOT NULL;
