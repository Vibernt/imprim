// Localize trailing ISO 3166-1 alpha-2 country codes in "City, CC" location strings.
export function placeName(locale, place) {
    if (typeof place !== 'string' || !place) return place;
    const parts = place.split(', ');
    const country = parts.at(-1);
    if (/^[A-Z]{2}$/.test(country)) {
        const name = new Intl.DisplayNames(locale, { type: 'region', fallback: 'none' }).of(country);
        if (name) parts[parts.length - 1] = name;
    }
    return parts.join(', ');
}
