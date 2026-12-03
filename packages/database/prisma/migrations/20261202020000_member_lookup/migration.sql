-- Extension-free normalization; generated fields stay consistent on EVERY profile writer.
CREATE FUNCTION gym_search_text(input text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
 SELECT lower(regexp_replace(translate(normalize(input, NFD), 'đĐ', 'dd'), U&'[\0300-\036f]', '', 'g'))
$$;
CREATE FUNCTION gym_search_phone(input text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
 SELECT CASE WHEN length(d) = 11 AND left(d, 2) = '84' THEN '0' || substring(d FROM 3) ELSE d END FROM (SELECT regexp_replace(input, '[^0-9]', '', 'g') d) p
$$;
ALTER TABLE member_profiles ADD COLUMN search_name text GENERATED ALWAYS AS (gym_search_text(full_name)) STORED;
ALTER TABLE member_profiles ADD COLUMN search_phone text GENERATED ALWAYS AS (gym_search_phone(phone)) STORED;
CREATE INDEX member_profiles_search_name_prefix_idx ON member_profiles (search_name text_pattern_ops);
CREATE INDEX member_profiles_search_phone_prefix_idx ON member_profiles (search_phone text_pattern_ops);
