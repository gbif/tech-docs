#!/usr/bin/env python3
#
# Build the term details used by the "Recommended terms by guide" page.
#
# Reads the terms the page can show (terms.csv and gbif-required.csv) and writes
# term-info.json next to them with, for each term:
#   - the Darwin Core Archive table(s) it belongs to, from GBIF's latest Event core,
#     Occurrence core and Humboldt extension (https://rs.gbif.org/extensions.json, isLatest);
#   - the Darwin Core Data Package table(s), from TDWG (GBIF publishes no DwC-DP definitions);
#   - its label, definition, comments and examples (GBIF first, then DwC-DP, then TDWG's
#     term_versions.csv for terms neither describes).
#
# The page only reads the JSON file, so it makes no requests to other sites.
# Not part of the site build: run it by hand after changing the CSV files or when GBIF
# publishes new versions, then commit term-info.json. The file is only rewritten when its
# content changes.
#
#   python3 fetch-term-info.py
#
# Standard library only.

import csv
import io
import json
import os
import sys
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'supplemental_ui', 'data', 'term-recommendations')
OUTPUT = os.path.join(DATA, 'term-info.json')

GBIF_EXTENSIONS = 'https://rs.gbif.org/extensions.json'
TDWG = 'https://raw.githubusercontent.com/tdwg/dwc/master/'
DWCDP_TABLES = TDWG + 'build/dwc-dp/dwc-dp-tables.csv'
DWCDP_FIELDS = TDWG + 'build/dwc-dp/dwc-dp-fields.csv'
TERM_VERSIONS = TDWG + 'vocabulary/term_versions.csv'

# The Darwin Core Archive tables the page uses, by GBIF identifier (rowType).
DWCA_TABLES = [
    {'id': 'event', 'label': 'Event', 'kind': 'core', 'rowType': 'http://rs.tdwg.org/dwc/terms/Event'},
    {'id': 'occurrence', 'label': 'Occurrence', 'kind': 'core', 'rowType': 'http://rs.tdwg.org/dwc/terms/Occurrence'},
    {'id': 'humboldt', 'label': 'Humboldt', 'kind': 'extension', 'rowType': 'http://rs.tdwg.org/eco/terms/Event'},
]

GBIF_NS = '{http://rs.gbif.org/extension/}'
DC_DESCRIPTION = '{http://purl.org/dc/terms/}description'


def get(url):
    req = urllib.request.Request(url, headers={'User-Agent': 'gbif-tech-docs-build'})
    with urllib.request.urlopen(req, timeout=60) as res:
        return res.read().decode('utf-8')


def read_csv_text(text):
    return list(csv.DictReader(io.StringIO(text.lstrip('﻿'))))


def wanted_iris():
    iris = set()
    with open(os.path.join(DATA, 'terms.csv'), encoding='utf-8') as f:
        iris.update(r['IRI'].strip() for r in csv.DictReader(f) if r.get('IRI', '').strip())
    with open(os.path.join(DATA, 'gbif-required.csv'), encoding='utf-8') as f:
        iris.update(r['IRI'].strip() for r in csv.DictReader(f) if r.get('IRI', '').strip())
    return iris


def add_info(info, iri, label, definition, comments, examples, source):
    if iri in info or not definition:
        return
    info[iri] = {'label': label or '', 'definition': definition, 'comments': comments or '',
                 'examples': examples or '', 'source': source}


def load_dwca(iris, info, sources):
    latest = {e['identifier']: e['url'] for e in json.loads(get(GBIF_EXTENSIONS))['extensions'] if e.get('isLatest')}
    tables, placements = [], {}
    for t in DWCA_TABLES:
        url = latest.get(t['rowType'])
        if not url:
            sys.exit('No latest GBIF definition for ' + t['rowType'])
        url = url.replace('http://', 'https://', 1)
        sources[t['id']] = url
        root = ET.fromstring(get(url))
        props = root.findall(GBIF_NS + 'property')
        tables.append(dict(t, url=url, count=len(props)))
        for p in props:
            iri = p.get('qualName')
            if iri not in iris:
                continue
            placements.setdefault(iri, []).append({
                'table': t['id'], 'field': p.get('name', ''),
                'required': p.get('required') == 'true', 'group': p.get('group', ''),
            })
            add_info(info, iri, p.get('label'), p.get(DC_DESCRIPTION), p.get('comments'), p.get('examples'), 'gbif')
        print('Darwin Core Archive: %s (%d properties)' % (url, len(props)))
    return {'tables': tables, 'placements': placements}


def load_dwcdp(iris, info, sources):
    sources['dwc-dp'] = TDWG + 'build/dwc-dp/'
    table_rows = read_csv_text(get(DWCDP_TABLES))
    field_rows = read_csv_text(get(DWCDP_FIELDS))
    placements = {}
    for t in table_rows:
        iri = t.get('dcterms:isVersionOf')
        if t.get('status') == 'defer' or iri not in iris:
            continue
        placements.setdefault(iri, []).append({'table': t['name'], 'field': '', 'ref': False, 'isTable': True, 'required': False})
        add_info(info, iri, t.get('title'), t.get('description'), t.get('notes'), t.get('example'), 'dwc-dp')
    for f in field_rows:
        iri = f.get('dcterms:isVersionOf')
        if f.get('status') == 'defer' or iri not in iris:
            continue
        ref = f.get('key') in ('fk', 'wfk')
        placements.setdefault(iri, []).append({'table': f['table'], 'field': f['name'], 'ref': ref, 'isTable': False,
                                               'required': f.get('required') == 'TRUE'})
        # A foreign key's wording describes the link, not the term.
        if not ref:
            add_info(info, iri, f.get('title'), f.get('description'), f.get('notes'), f.get('example'), 'dwc-dp')
    used = {p['table'] for ps in placements.values() for p in ps}
    tables = [{'id': t['name'], 'label': t.get('title') or t['name'], 'description': t.get('description', '')}
              for t in table_rows if t.get('status') != 'defer' and t['name'] in used]
    print('Darwin Core Data Package: %d tables used' % len(tables))
    return {'tables': tables, 'placements': placements}


def load_versions(iris, info, sources):
    missing = [i for i in iris if i not in info]
    if not missing:
        return
    sources['term_versions'] = TERM_VERSIONS
    best = {}
    for r in read_csv_text(get(TERM_VERSIONS)):
        iri = r.get('term_iri')
        if iri not in missing:
            continue
        prev = best.get(iri)
        if (not prev or (r['status'] == 'recommended' and prev['status'] != 'recommended')
                or (r['status'] == prev['status'] and r['issued'] > prev['issued'])):
            best[iri] = r
    for iri, r in best.items():
        add_info(info, iri, r.get('label'), r.get('definition'), r.get('comments'), r.get('examples'), 'term-versions')


def main():
    iris = wanted_iris()
    info, sources = {}, {}
    dwca = load_dwca(iris, info, sources)
    dwcdp = load_dwcdp(iris, info, sources)
    load_versions(iris, info, sources)
    out = {
        'generated': date.today().isoformat(),
        'sources': sources,
        'dwca': dwca,
        'dwcdp': dwcdp,
        'info': {k: info[k] for k in sorted(info)},
    }
    try:
        with open(OUTPUT, encoding='utf-8') as f:
            old = json.load(f)
        old['generated'] = out['generated']
    except (OSError, ValueError):
        old = None
    if old == out:
        print('No changes, %s left as it is.' % os.path.relpath(OUTPUT, HERE))
        return
    with open(OUTPUT, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=1, sort_keys=False)
        f.write('\n')
    undescribed = sorted(iris - set(info))
    print('Wrote %s: %d of %d terms described.' % (os.path.relpath(OUTPUT, HERE), len(info), len(iris)))
    if undescribed:
        print('No definition found for: ' + ', '.join(undescribed))


if __name__ == '__main__':
    main()
