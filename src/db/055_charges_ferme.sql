-- LES CHARGES DE LA FERME ENTRENT DANS LE BILAN DES BANDES
-- (Mengué et les éleveurs professionnels, 16 déc. 2026)
--
-- Le bénéfice d'une bande valait : recettes moins achats de stock. Ni le
-- bâtiment, ni le matériel, ni le loyer n'y entraient, alors qu'ils se
-- paient. Le propriétaire lisait un bénéfice plus beau que la réalité, et
-- c'est sur ce chiffre qu'il décide de relancer une bande.
--
-- TOUT EST ATTACHÉ À LA FERME, PAS AU POULAILLER (Ndeye, 16 déc. 2026).
-- Une ferme, c'est un bâtiment ; dedans il y a un ou plusieurs
-- poulaillers. Demander à quel poulailler appartient le loyer n'aurait
-- pas de sens, et obligerait à ressaisir la même chose trois fois.
--
-- TROIS RÈGLES, DONNÉES PAR MENGUÉ.
--
-- MATÉRIEL avicole : amorti sur 2 ans, en parts égales sur les bandes.
-- Un poulailler fait 6 bandes par an par défaut — c'est un réglage —,
-- donc une ferme de trois poulaillers en fait 18, et 36 sur deux ans.
-- Le matériel se répartit sur ces bandes-là : tout son coût finit porté,
-- rien ne se perd pendant les vides sanitaires, parce qu'un équipement
-- ne s'use que lorsqu'il y a des sujets dedans.
--
-- BÂTIMENT : amorti sur 10 ans et compté au MOIS, parce qu'il sert aussi
-- pendant le vide sanitaire. 15 000 000 F sur 120 mois font 125 000 F
-- par mois, et une bande de 45 jours en porte 45/30 — une fois et
-- demie, au prorata, et non deux mois pleins (tranché le 16 déc. 2026).
--
-- LOCATION : même prorata quand le loyer est mensuel. Certains louent au
-- contraire à la bande : le montant est alors porté tel quel, une fois.

ALTER TABLE poulaillers
  ADD COLUMN IF NOT EXISTS bandes_par_an INT NOT NULL DEFAULT 6;

DO $$
BEGIN
  ALTER TABLE poulaillers
    ADD CONSTRAINT poulaillers_bandes_par_an_check
    CHECK (bandes_par_an >= 1 AND bandes_par_an <= 12);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Ce que le propriétaire possède : bâtiment et matériel.
CREATE TABLE IF NOT EXISTS investissements (
  id SERIAL PRIMARY KEY,
  ferme_id INT NOT NULL REFERENCES fermes(id) ON DELETE CASCADE,
  type VARCHAR(20) NOT NULL CHECK (type IN ('materiel', 'batiment')),
  nom VARCHAR(150) NOT NULL,
  cout NUMERIC(12, 2) NOT NULL CHECK (cout > 0),
  -- La date d'ACHAT, pas celle de la saisie : un éleveur qui arrive sur
  -- la plateforme déclare ce qu'il possède déjà, et seules les bandes
  -- démarrées depuis cette date doivent le porter.
  date_achat DATE NOT NULL,
  duree_annees INT NOT NULL CHECK (duree_annees >= 1 AND duree_annees <= 30),
  cree_le TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS investissements_ferme ON investissements (ferme_id, type);

-- Ce qu'il loue, quand il ne possède pas.
CREATE TABLE IF NOT EXISTS locations (
  id SERIAL PRIMARY KEY,
  ferme_id INT NOT NULL REFERENCES fermes(id) ON DELETE CASCADE,
  nom VARCHAR(150) NOT NULL,
  montant NUMERIC(12, 2) NOT NULL CHECK (montant > 0),
  -- 'mensuel' : au prorata des jours de la bande.
  -- 'par_bande' : un montant forfaitaire, porté une fois par bande.
  mode VARCHAR(10) NOT NULL CHECK (mode IN ('mensuel', 'par_bande')),
  debut DATE NOT NULL,
  -- Un bail terminé ne pèse plus sur les bandes suivantes.
  fin DATE,
  cree_le TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT location_dates_coherentes CHECK (fin IS NULL OR fin >= debut)
);

CREATE INDEX IF NOT EXISTS locations_ferme ON locations (ferme_id);

-- Combien de bandes la ferme mène en une année : la somme des réglages
-- de ses poulaillers. C'est ce diviseur qui répartit le matériel.
CREATE OR REPLACE VIEW rythme_fermes AS
SELECT f.id AS ferme_id,
       GREATEST(COALESCE(sum(pl.bandes_par_an), 0), 1) AS bandes_par_an
  FROM fermes f
  LEFT JOIN poulaillers pl ON pl.ferme_id = f.id
 GROUP BY f.id;

-- Ce que chaque bande porte, ligne par ligne.
CREATE OR REPLACE VIEW charges_bandes AS

-- MATÉRIEL : une part égale, sur les N premières bandes de la ferme qui
-- suivent l'achat. On compte des bandes réelles, pas des années : une
-- ferme qui tourne plus lentement que prévu finit d'amortir plus tard,
-- ce qui est juste.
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
 WHERE l.mode = 'par_bande';

-- Le bilan déduit désormais ces charges.
--
-- Les colonnes existantes gardent leur nom, leur type et leur ordre —
-- seule façon de remplacer une vue sans la détruire — et
-- `total_charges_ferme` s'ajoute à la fin. `benefice_net` change de
-- valeur : c'est le but, et tous les écrans qui le lisent affichent du
-- même coup le bon chiffre.
CREATE OR REPLACE VIEW bilans_bandes AS
SELECT
  b.id AS bande_id,
  b.poulailler_id,
  b.numero,
  b.statut,
  b.date_debut,
  b.date_fin,
  (COALESCE(b.date_fin, now())::date - b.date_debut::date + 1) AS duree_jours,
  e.morts,
  e.vendus,
  e.taux_mortalite,
  COALESCE((SELECT sum(d.cout) FROM depenses_bandes d WHERE d.bande_id = b.id), 0)
    AS total_depenses,
  r.recettes AS total_recettes,
  r.sujets_sans_prix,
  r.recettes
    - COALESCE((SELECT sum(d.cout) FROM depenses_bandes d WHERE d.bande_id = b.id), 0)
    - COALESCE((SELECT sum(c.montant) FROM charges_bandes c WHERE c.bande_id = b.id), 0)
    AS benefice_net,
  COALESCE((SELECT sum(d.receptions_sans_prix) FROM depenses_bandes d
             WHERE d.bande_id = b.id AND d.poste <> 'poussins'), 0)
    AS receptions_sans_prix,
  (b.prix_unitaire_poussin IS NULL) AS poussins_sans_prix,
  COALESCE((SELECT sum(c.montant) FROM charges_bandes c WHERE c.bande_id = b.id), 0)
    AS total_charges_ferme
FROM bandes b
LEFT JOIN etat_bandes e ON e.bande_id = b.id
LEFT JOIN recettes_bandes r ON r.bande_id = b.id;
