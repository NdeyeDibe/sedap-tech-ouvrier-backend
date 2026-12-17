-- ENREGISTRER LE PAIEMENT D'UN SALAIRE
-- (Mengué, canevas écran 6, 17 déc. 2026)
--
-- La plateforme savait ce qu'un ouvrier COÛTE — son salaire mensuel, et
-- la part que chaque bande en porte — mais pas ce qui lui a été VERSÉ.
-- Deux questions différentes : la première sert au bilan d'une bande, la
-- seconde sert à savoir si on est à jour avec son personnel.
--
-- Sans cette table, « est-ce que Matar a été payé en novembre ? » n'avait
-- de réponse que dans la tête du propriétaire.

CREATE TABLE IF NOT EXISTS paiements_salaire (
  id            serial PRIMARY KEY,
  personnel_id  integer NOT NULL REFERENCES personnel(id) ON DELETE CASCADE,
  -- La ferme est redondante avec personnel.ferme_id, mais elle survit à
  -- la relecture : toutes les requêtes de cet écran partent de la ferme.
  ferme_id      integer NOT NULL REFERENCES fermes(id) ON DELETE CASCADE,
  montant       numeric(12, 2) NOT NULL CHECK (montant > 0),
  -- Le mois couvert, pas la date de versement : on paie souvent en
  -- retard, et c'est la période qui dit si on est à jour.
  annee         integer NOT NULL CHECK (annee BETWEEN 2020 AND 2100),
  mois          integer NOT NULL CHECK (mois BETWEEN 1 AND 12),
  paye_le       date NOT NULL DEFAULT CURRENT_DATE,
  note          varchar(200),
  cree_le       timestamptz NOT NULL DEFAULT now()
);

-- Un seul paiement par personne et par mois : deux lignes pour le même
-- mois seraient presque toujours une double saisie, pas une avance.
-- Corriger un montant se fait en modifiant la ligne existante.
CREATE UNIQUE INDEX IF NOT EXISTS paiements_salaire_unique
  ON paiements_salaire (personnel_id, annee, mois);

CREATE INDEX IF NOT EXISTS paiements_salaire_ferme
  ON paiements_salaire (ferme_id, annee, mois);
