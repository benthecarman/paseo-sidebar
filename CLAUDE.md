# Better Sidebar

## Minimum Paseo version

It is fine to raise the minimum Paseo daemon or app version when that makes an
implementation easier. Prefer that over fallbacks for older versions. Tell Ben
when you do it, and update these together:

- `requirements` in `paseo-plugin.json`
- The requirements line in `OVERVIEW.md`
- `@getpaseo/plugin` in `package.json`, if the change needs newer types
