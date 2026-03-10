#!/usr/bin/env node
/**
 * HMDB (Human Metabolome Database) MCP Server
 * Single-tool server providing access to HMDB metabolite data
 * including chemical properties, spectra, pathways, diseases,
 * and concentration data.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, } from '@modelcontextprotocol/sdk/types.js';
import axios from 'axios';
import * as cheerio from 'cheerio';
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function txt(data) {
    return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
}
function err(msg) {
    return {
        content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
        isError: true,
    };
}
/** Extract text content between XML tags. Returns first match or null. */
function xmlTag(xml, tag) {
    const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`);
    const m = xml.match(re);
    return m ? m[1].trim() : null;
}
/** Extract all text contents between XML tags. */
function xmlTagAll(xml, tag) {
    const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
    const results = [];
    let m;
    while ((m = re.exec(xml)) !== null) {
        results.push(m[1].trim());
    }
    return results;
}
/** Extract all blocks matching a parent tag, then extract child fields from each. */
function xmlBlocks(xml, blockTag, fields) {
    const blocks = xmlTagAll(xml, blockTag);
    return blocks.map((block) => {
        const record = {};
        for (const f of fields) {
            record[f] = xmlTag(block, f);
        }
        return record;
    });
}
/** Normalize HMDB ID to the full 13-character format (e.g., HMDB0000001). */
function normalizeHmdbId(id) {
    const cleaned = id.replace(/\s/g, '').toUpperCase();
    // Handle both HMDB0000001 and HMDB00001 formats
    const match = cleaned.match(/^HMDB(\d+)$/);
    if (!match)
        return cleaned;
    return `HMDB${match[1].padStart(7, '0')}`;
}
// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------
const BASE_URL = 'https://hmdb.ca';
const api = axios.create({
    baseURL: BASE_URL,
    timeout: 60000,
    headers: {
        'User-Agent': 'HMDB-MCP-Server/1.0.0 (scientific-research)',
        Accept: 'application/xml, text/html, */*',
    },
    maxRedirects: 5,
});
/** Fetch the full XML for a metabolite by HMDB ID. */
async function fetchMetaboliteXml(hmdbId) {
    const id = normalizeHmdbId(hmdbId);
    const res = await api.get(`/metabolites/${id}.xml`, { responseType: 'text' });
    return res.data;
}
// ---------------------------------------------------------------------------
// Method handlers
// ---------------------------------------------------------------------------
async function getMetabolite(args) {
    const hmdbId = args.hmdb_id;
    if (!hmdbId)
        return err('hmdb_id is required (e.g., HMDB0000001)');
    const xml = await fetchMetaboliteXml(hmdbId);
    const name = xmlTag(xml, 'name');
    const description = xmlTag(xml, 'description');
    const formula = xmlTag(xml, 'chemical_formula');
    const smiles = xmlTag(xml, 'smiles');
    const inchi = xmlTag(xml, 'inchi');
    const inchikey = xmlTag(xml, 'inchikey');
    const avgMw = xmlTag(xml, 'average_molecular_weight');
    const monoMw = xmlTag(xml, 'monisotopic_molecular_weight');
    const state = xmlTag(xml, 'state');
    const kingdom = xmlTag(xml, 'kingdom');
    const directParent = xmlTag(xml, 'direct_parent');
    const superClass = xmlTag(xml, 'super_class');
    const hmdbClass = xmlTag(xml, 'class');
    const subClass = xmlTag(xml, 'sub_class');
    // Biofluid and tissue locations
    const biofluids = xmlTagAll(xml, 'biofluid');
    const tissues = xmlTagAll(xml, 'tissue');
    // Pathways (names only)
    const pathwayNames = xmlTagAll(xml, 'pathway').length > 0
        ? xmlBlocks(xml, 'pathway', ['name', 'smpdb_id', 'kegg_map_id']).filter((p) => p.name)
        : [];
    // Disease associations
    const diseases = xmlBlocks(xml, 'disease', ['name', 'omim_id', 'references']);
    // Truncate description
    const shortDesc = description && description.length > 1000
        ? description.slice(0, 1000) + '...'
        : description;
    return txt({
        hmdb_id: normalizeHmdbId(hmdbId),
        name,
        description: shortDesc,
        chemical_formula: formula,
        average_molecular_weight: avgMw,
        monoisotopic_molecular_weight: monoMw,
        smiles,
        inchi,
        inchikey,
        state,
        taxonomy: {
            kingdom,
            super_class: superClass,
            class: hmdbClass,
            sub_class: subClass,
            direct_parent: directParent,
        },
        biofluid_locations: biofluids,
        tissue_locations: tissues,
        pathways: pathwayNames.slice(0, 30),
        diseases: diseases.slice(0, 30),
    });
}
async function searchMetabolites(args) {
    const query = args.query;
    if (!query)
        return err('query is required (e.g., "glucose", "caffeine")');
    const res = await api.get('/unearth/q', {
        params: {
            query,
            searcher: 'metabolites',
            button: '',
        },
        responseType: 'text',
    });
    const html = res.data;
    const $ = cheerio.load(html);
    const results = [];
    // Parse search result rows - HMDB search results typically have links to metabolite pages
    $('a[href*="/metabolites/HMDB"]').each((_i, el) => {
        const href = $(el).attr('href') || '';
        const match = href.match(/\/metabolites\/(HMDB\d+)/);
        if (match) {
            const text = $(el).text().trim();
            if (text && !results.find((r) => r.hmdb_id === match[1])) {
                results.push({
                    hmdb_id: match[1],
                    name: text,
                });
            }
        }
    });
    // Also try parsing table rows if present
    if (results.length === 0) {
        $('tr').each((_i, row) => {
            const cells = $(row).find('td');
            if (cells.length >= 2) {
                const idCell = $(cells[0]).text().trim();
                const nameCell = $(cells[1]).text().trim();
                if (idCell.match(/^HMDB\d+$/)) {
                    results.push({ hmdb_id: idCell, name: nameCell });
                }
            }
        });
    }
    const limit = args.limit || 25;
    return txt({
        query,
        total_results: results.length,
        results: results.slice(0, limit),
    });
}
async function getMetaboliteProperties(args) {
    const hmdbId = args.hmdb_id;
    if (!hmdbId)
        return err('hmdb_id is required');
    const xml = await fetchMetaboliteXml(hmdbId);
    return txt({
        hmdb_id: normalizeHmdbId(hmdbId),
        name: xmlTag(xml, 'name'),
        chemical_formula: xmlTag(xml, 'chemical_formula'),
        average_molecular_weight: xmlTag(xml, 'average_molecular_weight'),
        monoisotopic_molecular_weight: xmlTag(xml, 'monisotopic_molecular_weight'),
        smiles: xmlTag(xml, 'smiles'),
        inchi: xmlTag(xml, 'inchi'),
        inchikey: xmlTag(xml, 'inchikey'),
        state: xmlTag(xml, 'state'),
        experimental_properties: xmlBlocks(xml, 'property', ['kind', 'value', 'source']),
        predicted_properties: xmlBlocks(xml, 'property', ['kind', 'value', 'source']),
    });
}
async function getMetaboliteSpectra(args) {
    const hmdbId = args.hmdb_id;
    if (!hmdbId)
        return err('hmdb_id is required');
    const xml = await fetchMetaboliteXml(hmdbId);
    const spectra = xmlBlocks(xml, 'spectrum', [
        'type',
        'spectrum_id',
        'nucleus',
        'frequency',
        'solvent',
        'references',
    ]);
    // Also extract from spectra section
    const nmrSpectra = xmlBlocks(xml, 'ms_ms_spectrum', [
        'id',
        'ionization_mode',
        'collision_energy',
    ]);
    const cSpectra = xmlBlocks(xml, 'c_ms_spectrum', [
        'id',
        'ionization_mode',
        'collision_energy',
    ]);
    return txt({
        hmdb_id: normalizeHmdbId(hmdbId),
        name: xmlTag(xml, 'name'),
        spectra: spectra.length > 0 ? spectra : undefined,
        ms_ms_spectra: nmrSpectra.length > 0 ? nmrSpectra : undefined,
        c_ms_spectra: cSpectra.length > 0 ? cSpectra : undefined,
        note: 'Full spectral data available at https://hmdb.ca/metabolites/' + normalizeHmdbId(hmdbId) + '#spectra',
    });
}
async function getMetabolitePathways(args) {
    const hmdbId = args.hmdb_id;
    if (!hmdbId)
        return err('hmdb_id is required');
    const xml = await fetchMetaboliteXml(hmdbId);
    const pathways = xmlBlocks(xml, 'pathway', ['name', 'smpdb_id', 'kegg_map_id']);
    // Also extract biological properties context
    const biofluids = xmlTagAll(xml, 'biofluid');
    const tissues = xmlTagAll(xml, 'tissue');
    const cellularLocations = xmlTagAll(xml, 'cellular_location');
    return txt({
        hmdb_id: normalizeHmdbId(hmdbId),
        name: xmlTag(xml, 'name'),
        pathways: pathways.filter((p) => p.name),
        biofluid_locations: biofluids,
        tissue_locations: tissues,
        cellular_locations: cellularLocations,
    });
}
async function getMetaboliteDiseases(args) {
    const hmdbId = args.hmdb_id;
    if (!hmdbId)
        return err('hmdb_id is required');
    const xml = await fetchMetaboliteXml(hmdbId);
    const diseases = xmlBlocks(xml, 'disease', ['name', 'omim_id', 'references']);
    return txt({
        hmdb_id: normalizeHmdbId(hmdbId),
        name: xmlTag(xml, 'name'),
        total_diseases: diseases.length,
        diseases: diseases.filter((d) => d.name),
    });
}
async function getMetaboliteConcentrations(args) {
    const hmdbId = args.hmdb_id;
    if (!hmdbId)
        return err('hmdb_id is required');
    const xml = await fetchMetaboliteXml(hmdbId);
    const normalConcentrations = xmlBlocks(xml, 'normal_concentration', [
        'biospecimen',
        'concentration_value',
        'concentration_units',
        'subject_age',
        'subject_sex',
        'subject_condition',
        'references',
    ]);
    const abnormalConcentrations = xmlBlocks(xml, 'abnormal_concentration', [
        'biospecimen',
        'concentration_value',
        'concentration_units',
        'patient_age',
        'patient_sex',
        'patient_information',
        'references',
    ]);
    return txt({
        hmdb_id: normalizeHmdbId(hmdbId),
        name: xmlTag(xml, 'name'),
        normal_concentrations: normalConcentrations,
        abnormal_concentrations: abnormalConcentrations,
    });
}
async function searchByMass(args) {
    const mass = args.mass;
    if (!mass)
        return err('mass is required (molecular weight in Da)');
    const tolerance = args.tolerance || 0.05;
    // HMDB has a mass search via the web interface
    const res = await api.get('/spectra/ms/search', {
        params: {
            utf8: '\u2713',
            query_masses: mass.toString(),
            tolerance: tolerance.toString(),
            tolerance_units: 'Da',
            adduct_type: 'M-H',
            commit: 'Search',
        },
        responseType: 'text',
    });
    const html = res.data;
    const $ = cheerio.load(html);
    const results = [];
    // Parse search results table
    $('table tbody tr').each((_i, row) => {
        const cells = $(row).find('td');
        if (cells.length >= 3) {
            const idLink = $(cells[0]).find('a[href*="HMDB"]');
            const href = idLink.attr('href') || '';
            const hmdbMatch = href.match(/(HMDB\d+)/);
            if (hmdbMatch) {
                results.push({
                    hmdb_id: hmdbMatch[1],
                    name: $(cells[1]).text().trim() || idLink.text().trim(),
                    adduct: $(cells[2]).text().trim(),
                    adduct_mw: $(cells[3]).text().trim(),
                });
            }
        }
    });
    // Fallback: parse any HMDB links from the page
    if (results.length === 0) {
        $('a[href*="/metabolites/HMDB"]').each((_i, el) => {
            const href = $(el).attr('href') || '';
            const match = href.match(/\/metabolites\/(HMDB\d+)/);
            if (match) {
                const text = $(el).text().trim();
                if (text && !results.find((r) => r.hmdb_id === match[1])) {
                    results.push({
                        hmdb_id: match[1],
                        name: text,
                        adduct: '',
                        adduct_mw: '',
                    });
                }
            }
        });
    }
    const limit = args.limit || 25;
    return txt({
        query_mass: mass,
        tolerance,
        tolerance_units: 'Da',
        total_results: results.length,
        results: results.slice(0, limit),
    });
}
// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------
const METHODS = [
    'get_metabolite',
    'search_metabolites',
    'get_metabolite_properties',
    'get_metabolite_spectra',
    'get_metabolite_pathways',
    'get_metabolite_diseases',
    'get_metabolite_concentrations',
    'search_by_mass',
];
const server = new Server({ name: 'hmdb-server', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
        {
            name: 'hmdb_data',
            description: 'Query the Human Metabolome Database (HMDB) for metabolite data including chemical properties, biological pathways, disease associations, concentrations, and spectral data. Choose a method and supply its parameters.',
            inputSchema: {
                type: 'object',
                properties: {
                    method: {
                        type: 'string',
                        enum: METHODS,
                        description: [
                            'get_metabolite - Fetch comprehensive metabolite data by HMDB ID (name, formula, SMILES, InChI, description, locations, pathways, diseases)',
                            'search_metabolites - Search HMDB by metabolite name or keyword',
                            'get_metabolite_properties - Fetch chemical/physical properties (MW, logP, pKa, solubility, state)',
                            'get_metabolite_spectra - Get spectral data references (NMR, MS/MS) for a metabolite',
                            'get_metabolite_pathways - Get biological pathways, biofluid/tissue/cellular locations',
                            'get_metabolite_diseases - Get disease associations with OMIM references',
                            'get_metabolite_concentrations - Get normal and abnormal concentration data across biofluids',
                            'search_by_mass - Search metabolites by molecular weight with tolerance',
                        ].join('\n'),
                    },
                    hmdb_id: {
                        type: 'string',
                        description: 'HMDB accession ID (e.g., HMDB0000001 or HMDB00001). Used by get_metabolite, get_metabolite_properties, get_metabolite_spectra, get_metabolite_pathways, get_metabolite_diseases, get_metabolite_concentrations.',
                    },
                    query: {
                        type: 'string',
                        description: 'Search term for search_metabolites (e.g., "glucose", "caffeine", "dopamine").',
                    },
                    mass: {
                        type: 'number',
                        description: 'Molecular weight in Daltons for search_by_mass.',
                    },
                    tolerance: {
                        type: 'number',
                        description: 'Mass tolerance in Da for search_by_mass (default: 0.05).',
                    },
                    limit: {
                        type: 'integer',
                        description: 'Max results to return for search methods (default: 25).',
                    },
                },
                required: ['method'],
            },
        },
    ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== 'hmdb_data') {
        return err(`Unknown tool: ${request.params.name}`);
    }
    const args = (request.params.arguments ?? {});
    const method = args.method;
    try {
        switch (method) {
            case 'get_metabolite':
                return await getMetabolite(args);
            case 'search_metabolites':
                return await searchMetabolites(args);
            case 'get_metabolite_properties':
                return await getMetaboliteProperties(args);
            case 'get_metabolite_spectra':
                return await getMetaboliteSpectra(args);
            case 'get_metabolite_pathways':
                return await getMetabolitePathways(args);
            case 'get_metabolite_diseases':
                return await getMetaboliteDiseases(args);
            case 'get_metabolite_concentrations':
                return await getMetaboliteConcentrations(args);
            case 'search_by_mass':
                return await searchByMass(args);
            default:
                return err(`Unknown method: ${method}. Valid: ${METHODS.join(', ')}`);
        }
    }
    catch (e) {
        const axErr = e;
        if (axErr.response) {
            const status = axErr.response.status;
            if (status === 403) {
                return err(`HMDB returned 403 Forbidden. The site may be behind Cloudflare protection. ` +
                    `Try again later or check if hmdb.ca is accessible from your network.`);
            }
            if (status === 404) {
                return err(`Metabolite not found. Check the HMDB ID format (e.g., HMDB0000001).`);
            }
            return err(`HMDB ${status}: ${axErr.response.statusText}`);
        }
        return err(e instanceof Error ? e.message : String(e));
    }
});
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('HMDB MCP Server running on stdio');
}
main().catch((e) => {
    console.error('Server error:', e);
    process.exit(1);
});
