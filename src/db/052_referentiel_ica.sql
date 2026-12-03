-- Le référentiel d'indice de conversion alimentaire — documents
-- transmis par Mengué, 3 déc. 2026.
--
-- CE QUE C'EST. L'ICA (indice de conversion alimentaire, FCR en
-- anglais) répond à une question : combien de kilos d'aliment faut-il
-- pour produire un kilo de poulet vif ? Plus il est bas, mieux la bande
-- transforme ce qu'elle mange.
--
--   ICA = aliment consommé (kg) ÷ gain de poids vif (kg)
--
-- La cible dépend de l'âge ET de la souche : à J7 un Ross 308 vise
-- 0,780 quand un Cobb 500 vise 0,891. Comparer une bande à la mauvaise
-- souche donnerait un verdict faux, d'où une ligne par jour et par
-- souche.
--
-- EN BASE PLUTÔT QU'EN DUR, parce que le guide le demande
-- explicitement : l'équipe technique doit pouvoir ajuster ces valeurs
-- selon les données de terrain et les validations vétérinaires, sans
-- qu'on redéploie l'application.
--
-- SOURCES. Ross 308 : Aviagen, Broiler Performance Objectives 2022,
-- données « as-hatched », FCR cumulatif. Cobb 500 : référentiel établi
-- par Mengué ; ses six premiers jours sont des estimations, marquées
-- comme telles pour que l'écran puisse le dire.
--
-- CE QUI N'EST PAS ICI : les marges de couleur (vert, orange, rouge).
-- Elles valent cible + 0,05 et cible + 0,10 pour les deux souches, et
-- sont une convention interne SEDAP'Tech, pas une norme du sélectionneur
-- — elles vivent donc dans le code, en un seul endroit.
--
-- Rejouable sans risque : ON CONFLICT DO NOTHING, et aucune valeur déjà
-- ajustée par SEDAP n'est écrasée.
--
-- Pas de BEGIN/COMMIT : migrate.js enveloppe déjà chaque fichier.

CREATE TABLE IF NOT EXISTS referentiel_ica (
  souche     text          NOT NULL,
  jour       integer       NOT NULL CHECK (jour BETWEEN 1 AND 60),
  cible      numeric(5,3)  NOT NULL CHECK (cible > 0),
  -- Vrai quand la valeur est une estimation et non une donnée du
  -- sélectionneur : l'écran le signale plutôt que de la faire passer
  -- pour officielle.
  estimation boolean       NOT NULL DEFAULT false,
  PRIMARY KEY (souche, jour)
);

INSERT INTO referentiel_ica (souche, jour, cible, estimation) VALUES
  ('ross308', 1, 0.196, false),
  ('ross308', 2, 0.352, false),
  ('ross308', 3, 0.476, false),
  ('ross308', 4, 0.577, false),
  ('ross308', 5, 0.658, false),
  ('ross308', 6, 0.724, false),
  ('ross308', 7, 0.780, false),
  ('ross308', 8, 0.826, false),
  ('ross308', 9, 0.865, false),
  ('ross308', 10, 0.900, false),
  ('ross308', 11, 0.930, false),
  ('ross308', 12, 0.957, false),
  ('ross308', 13, 0.982, false),
  ('ross308', 14, 1.005, false),
  ('ross308', 15, 1.026, false),
  ('ross308', 16, 1.047, false),
  ('ross308', 17, 1.066, false),
  ('ross308', 18, 1.086, false),
  ('ross308', 19, 1.105, false),
  ('ross308', 20, 1.123, false),
  ('ross308', 21, 1.142, false),
  ('ross308', 22, 1.160, false),
  ('ross308', 23, 1.178, false),
  ('ross308', 24, 1.196, false),
  ('ross308', 25, 1.214, false),
  ('ross308', 26, 1.233, false),
  ('ross308', 27, 1.251, false),
  ('ross308', 28, 1.269, false),
  ('ross308', 29, 1.288, false),
  ('ross308', 30, 1.306, false),
  ('ross308', 31, 1.325, false),
  ('ross308', 32, 1.343, false),
  ('ross308', 33, 1.362, false),
  ('ross308', 34, 1.381, false),
  ('ross308', 35, 1.399, false),
  ('ross308', 36, 1.418, false),
  ('ross308', 37, 1.437, false),
  ('ross308', 38, 1.456, false),
  ('ross308', 39, 1.474, false),
  ('ross308', 40, 1.493, false),
  ('ross308', 41, 1.512, false),
  ('ross308', 42, 1.531, false),
  ('ross308', 43, 1.550, false),
  ('ross308', 44, 1.569, false),
  ('ross308', 45, 1.587, false),
  ('cobb500', 1, 0.800, true),
  ('cobb500', 2, 0.810, true),
  ('cobb500', 3, 0.820, true),
  ('cobb500', 4, 0.830, true),
  ('cobb500', 5, 0.850, true),
  ('cobb500', 6, 0.870, true),
  ('cobb500', 7, 0.891, false),
  ('cobb500', 8, 0.917, false),
  ('cobb500', 9, 0.933, false),
  ('cobb500', 10, 0.952, false),
  ('cobb500', 11, 0.971, false),
  ('cobb500', 12, 0.991, false),
  ('cobb500', 13, 1.012, false),
  ('cobb500', 14, 1.029, false),
  ('cobb500', 15, 1.050, false),
  ('cobb500', 16, 1.072, false),
  ('cobb500', 17, 1.094, false),
  ('cobb500', 18, 1.116, false),
  ('cobb500', 19, 1.138, false),
  ('cobb500', 20, 1.160, false),
  ('cobb500', 21, 1.182, false),
  ('cobb500', 22, 1.203, false),
  ('cobb500', 23, 1.224, false),
  ('cobb500', 24, 1.245, false),
  ('cobb500', 25, 1.265, false),
  ('cobb500', 26, 1.284, false),
  ('cobb500', 27, 1.303, false),
  ('cobb500', 28, 1.322, false),
  ('cobb500', 29, 1.340, false),
  ('cobb500', 30, 1.358, false),
  ('cobb500', 31, 1.375, false),
  ('cobb500', 32, 1.392, false),
  ('cobb500', 33, 1.409, false),
  ('cobb500', 34, 1.425, false),
  ('cobb500', 35, 1.441, false),
  ('cobb500', 36, 1.457, false),
  ('cobb500', 37, 1.474, false),
  ('cobb500', 38, 1.490, false),
  ('cobb500', 39, 1.506, false),
  ('cobb500', 40, 1.522, false),
  ('cobb500', 41, 1.539, false),
  ('cobb500', 42, 1.555, false),
  ('cobb500', 43, 1.573, false),
  ('cobb500', 44, 1.590, false),
  ('cobb500', 45, 1.608, false)
ON CONFLICT (souche, jour) DO NOTHING;
