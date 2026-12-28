const express = require("express");
const { installPostgresRoutes } = require('./lib/postgresBackend');
const { installDataRoutes } = require('./lib/dataApi');
const cors = require("cors");
const path = require("path");
const { verifyAndComputeCanonical, applyPrimaryMaterialOverrides } = require("./lib/geometryPhase1");
const { itemizeChangeOrder } = require('./public/financial-rules');
const { dimensionCatalog, applyAreaTakeoffs, takeoffPrompt } = require('./lib/flatAreaTakeoff');
const app = express();
// Railway terminates HTTPS at its edge proxy. Trust only the immediate proxy.
app.set("trust proxy", 1);
const PORT = process.env.PORT || 5000;
const APP_BUILD_INFO = {
  environment: process.env.APP_ENVIRONMENT || process.env.NODE_ENV || 'local',
  branch: process.env.RAILWAY_GIT_BRANCH || process.env.GIT_BRANCH || 'staging',
  commit: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT || 'local-dev',
  buildId: process.env.APP_BUILD_ID || process.env.RAILWAY_SERVICE_ID || 'local-build',
  generatedAt: new Date().toISOString(),
  source: 'runtime-env'
};
const AI_BREAKDOWN_EXPERIMENT = false;

function removeAnsweredIntakeQuestions(result,questionContext){
  if(!result||result.action!=='questions'||!Array.isArray(result.questions))return result;
  const normalized=q=>String(q||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  const answered=new Set();
  for(const entry of (questionContext&&questionContext.history)||[]){
    if(typeof entry.answer==='string'&&entry.answer.trim()){
      for(const q of entry.questions||[])answered.add(normalized(q));
    }
  }
  const questions=result.questions.filter(q=>!answered.has(normalized(q)));
  if(questions.length===result.questions.length)return result;
  if(questions.length)return Object.assign({},result,{questions});
  return {action:'ready',message:'Previous answers retained. Unknown details must remain clearly stated assumptions.'};
}
function buildEstimateExclusionsSchema(){
  return {type:'json_schema',json_schema:{name:'estimate_exclusions',strict:true,schema:{type:'object',additionalProperties:false,required:['action','exclusions','message'],properties:{action:{type:'string',enum:['exclusions']},exclusions:{type:'array',items:{type:'string'}},message:{type:'string'}}}}};
}

function _round2(n){ return Math.round((parseFloat(n)||0)*100)/100; }

function buildMaterialCompletenessContractText(){
  return " Material completeness contract: Include the complete direct-material package required to perform the stated scope, including all major materials and any obvious supporting, secondary, accessory, fastening, connection, or installation-support items reasonably necessary for completion. Do not omit required materials merely because they are secondary, accessory, or installation-support items. Quantities must be tied to a clear quantity basis or measured takeoff. Use the same material completeness standard for materially similar scope/context and do not arbitrarily change the material package between otherwise similar runs.";
}

function buildMaterialPricingContractText(){
  return " unitCost means direct material acquisition cost only for one unit of the material before labor, installation, equipment, subcontractor cost, overhead, profit, markup, tax, or delivery unless specifically required separately. " +
    "The model must not include installed cost, fully burdened market price, contractor margin, labor, or markup in unitCost. " +
    "This is the approximate cost a contractor would expect to pay to acquire the material itself for the project. The server applies markup/OHP authoritatively after the model returns the direct material unit cost. " +
    buildMaterialCompletenessContractText();
}

function buildFlatPricingContractText(){
  return " Flat line-item pricing: Keep Labor, Materials, Subcontractor, Equipment, Permits & Fees, Allowance, and Other as separate cost categories. " +
    "For work the contractor supplies and installs, include both the complete Materials package and separate Labor rows; a priced material row does not pay for installation. " +
    "Labor rows use total person-hours as qty, hrs as unit, and the supplied company hourly labor rate as unitCost. " +
    "Only Materials rows use direct material acquisition cost as unitCost; exclude labor and markup from material prices. " +
    "Subcontractor, Equipment, Permits & Fees, Allowance, and Other rows use the direct cost of that service, rental, fee, or allowance, never a material-only price. " +
    "Do not double-count installation labor already included in an explicitly subcontracted installed price. Honor explicit owner-supplied materials or excluded labor. " +
    "All unit costs are before markup, profit, and tax; total = qty * unitCost. Markup is applied once by Contractor Desk. " +
    buildMaterialCompletenessContractText();
}

function normalizeFlatGeneratedItems(parsed, laborRate){
  const rate=Number(laborRate);
  for(const item of Array.isArray(parsed.lineItems)?parsed.lineItems:[]){
    if(!Number.isFinite(item.qty)||item.qty<=0||!Number.isFinite(item.unitCost)||item.unitCost<0)throw new Error('Invalid generated quantity or direct cost');
    if(item.category==='Labor'){
      if(!Number.isFinite(rate)||rate<=0||!/^(hrs?|hours?)$/i.test(item.unit))throw new Error('Generated labor must use person-hours and the company rate');
      item.unitCost=rate;
    }
    item.total=_round2(item.qty*item.unitCost);
  }
  return parsed;
}

function buildFlatCOResponse(parsed, body) {
  if (!parsed || !Array.isArray(parsed.lineItems) || !parsed.lineItems.length) {
    throw new Error('AI did not return any priced change-order items.');
  }
  const allowed = ['Labor', 'Materials', 'Subcontractor', 'Equipment', 'Permits & Fees', 'Allowance', 'Other'];
  if (parsed.lineItems.some(item => !item || !allowed.includes(item.category) ||
      typeof item.desc !== 'string' || !item.desc.trim() ||
      typeof item.unit !== 'string' || !item.unit.trim())) {
    throw new Error('AI returned an invalid change-order item.');
  }
  const markupPct = Number(body.markup ?? 20);
  if (!Number.isFinite(markupPct) || markupPct < 0) throw new Error('Invalid company overhead and profit percentage.');
  const { lineItems } = normalizeFlatGeneratedItems(parsed, body.laborRate ?? 85);
  const priced = lineItems.map(({category, desc, qty, unit, unitCost, total}) =>
    ({category, desc, qty, unit, unitCost, total, markup: markupPct}));
  const {base:baseCost,extra:markupAmount,total:finalTotal}=itemizeChangeOrder(priced);
  if (!Number.isFinite(finalTotal)) throw new Error('Invalid calculated change-order total.');
  return {title: parsed.title || body.title || '', description: parsed.description || body.description || '',
    lineItems: priced, baseCost, markupPct, markupAmount, budgetImpact: finalTotal, clientTotal: finalTotal, finalTotal};
}

function buildFlatCOGenerateSchema(){
  const string = {type:'string'}, number = {type:'number'};
  return {type:'json_schema',json_schema:{name:'change_order_generate_flat',strict:true,schema:{
    type:'object',additionalProperties:false,required:['title','description','lineItems'],properties:{
      title:string, description:string, lineItems:{type:'array',items:{type:'object',additionalProperties:false,
        required:['category','desc','qty','unit','unitCost'],properties:{category:{type:'string',
          enum:['Labor','Materials','Subcontractor','Equipment','Permits & Fees','Allowance','Other']},
          desc:string,qty:number,unit:string,unitCost:number}}}
    }
  }}};
}

function buildFlatEstimateGenerateSchema(){
  return {
    type: 'json_schema',
    json_schema: {
      name: 'estimate_generate_flat_schema',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'action',
          'lineItems',
          'quantityTakeoffs',
          'deleteIndexes',
          'updateItems',
          'residentialSummary',
          'projectScope',
          'workIncluded',
          'conditionsAssumptions',
          'narrativeUpdate',
          'exclusions',
          'message'
        ],
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'ready'] },
          quantityTakeoffs: {
            type: 'array', items: {
              type: 'object', additionalProperties: false,
              required: ['lineItemIndex','dimensionIndexes','subtractDimensionIndexes','wastePercent'],
              properties: {
                lineItemIndex: {type:'integer'},
                dimensionIndexes: {type:'array',items:{type:'integer'}},
                subtractDimensionIndexes: {type:'array',items:{type:'integer'}},
                wastePercent: {type:'number'}
              }
            }
          },
          lineItems: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['category', 'desc', 'qty', 'unit', 'unitCost', 'total', 'markup', 'isNewWork'],
              properties: {
                isNewWork: { type: 'boolean' },
                category: { type: 'string' },
                desc: { type: 'string' },
                qty: { type: 'number' },
                unit: { type: 'string' },
                unitCost: { type: 'number' },
                total: { type: 'number' },
                markup: { type: 'number' }
              }
            }
          },
          deleteIndexes: {
            type: 'array',
            items: { type: 'integer' }
          },
          updateItems: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['index', 'category', 'desc', 'qty', 'unit', 'unitCost', 'total', 'markup'],
              properties: {
                index: { type: 'integer' },
                category: { type: 'string' },
                desc: { type: 'string' },
                qty: { type: 'number' },
                unit: { type: 'string' },
                unitCost: { type: 'number' },
                total: { type: 'number' },
                markup: { type: 'number' }
              }
            }
          },
          narrativeUpdate: {
            type: 'object', additionalProperties: false,
            required: ['residentialSummary', 'projectScope', 'workIncluded', 'conditionsAssumptions'],
            properties: {
              residentialSummary: { type: 'boolean' }, projectScope: { type: 'boolean' },
              workIncluded: { type: 'boolean' }, conditionsAssumptions: { type: 'boolean' }
            }
          },
          residentialSummary: { type: 'string' },
          projectScope: { type: 'string' },
          workIncluded: { type: 'array', items: { type: 'string' } },
          conditionsAssumptions: { type: 'array', items: { type: 'string' } },
          exclusions: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' }
        }
      }
    }
  };
}

function detectGenerationFailure(data, mode){
  if (!data || typeof data !== 'object') return { failed: false };
  if (mode !== 'estimate-generate' && mode !== 'change-order-generate' && mode !== 'estimate-exclusions') return { failed: false };

  const openaiChoice = (data && data._raw && data._raw.choices && data._raw.choices[0]) ||
    (data && data.choices && data.choices[0]) || null;
  const openaiFinishReason = openaiChoice && openaiChoice.finish_reason ? openaiChoice.finish_reason : null;
  const anthropicStopReason = data && data.stop_reason ? data.stop_reason : null;

  if (anthropicStopReason === 'max_tokens') {
    return {
      failed: true,
      error: 'generation_truncated',
      message: 'AI estimate generation was truncated by the token limit and could not be trusted.'
    };
  }

  if (openaiFinishReason === 'length') {
    return {
      failed: true,
      error: 'generation_truncated',
      message: 'OpenAI estimate generation was truncated by the output token limit and could not be trusted.'
    };
  }

  return { failed: false };
}

const MATERIAL_PRICE_CATALOG = Object.freeze({
  'nm-b 12/2': { unit: 'ft', unitCost: 0.72, aliases: ['romex 12/2', 'romex 12-2', 'nm-b 12-2', '12/2 nm-b', '12-2 nm-b', 'nm b 12 2', '12 2 nm-b', '12/2 romex', '12-2 romex', 'romex 12 2', '12 2 romex', '12 gauge 2 conductor nm-b', '12 gauge 2 conductor nmb', '12 gauge 2 conductor romex', '12-2 wire', '12/2 wire', '12 2 wire'] },
  'nm-b 14/2': { unit: 'ft', unitCost: 0.58, aliases: ['romex 14/2', 'romex 14-2', 'nm-b 14-2', '14/2 nm-b', '14-2 nm-b', 'nm b 14 2', '14 2 nm-b', '14/2 romex', '14-2 romex', 'romex 14 2', '14 2 romex', '14 gauge 2 conductor nm-b', '14 gauge 2 conductor nmb', '14 gauge 2 conductor romex', '14-2 wire', '14/2 wire', '14 2 wire'] },
  'standard single-gang electrical box': { unit: 'ea', unitCost: 2.35, aliases: ['single-gang electrical box', 'single gang electrical box', 'single gang box', 'single-gang box', 'standard single gang box', 'single gang old work box', 'old work box'] },
  'wire connectors / wire nuts': { unit: 'ea', unitCost: 0.45, aliases: ['wire connectors', 'wire nuts', 'connector', 'wire nut', 'wire connectors / wire nuts', 'wire connectors and wire nuts'] },
  'grounding wire': { unit: 'ft', unitCost: 0.22, aliases: ['grounding wire', 'ground wire', 'equipment grounding conductor', 'egc'] },
  'electrical staples/clamps': { unit: 'ea', unitCost: 0.18, aliases: ['electrical staples', 'staples', 'electrical clamps', 'clamps', 'staple', 'clamp'] }
});

function normalizeMaterialDescription(value){
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/[-–—]/g, '-')
    .replace(/[\/]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeMaterialUnit(value){
  if (typeof value !== 'string') return '';
  const normalized = value.toLowerCase().trim();
  if (!normalized) return '';
  if (['ft', 'foot', 'feet', 'lf', 'linear foot', 'linear feet'].includes(normalized)) return 'ft';
  if (['ea', 'each', 'piece', 'pc'].includes(normalized)) return 'ea';
  if (['sqft', 'square foot', 'square feet', 'sf', 'ft2', 'sq ft'].includes(normalized)) return 'sqft';
  return normalized;
}

function inferRepairCategoryFromDescription(desc){
  if (!desc) return null;
  const text = String(desc).toLowerCase();
  if (/(paint|repaint|stain block|stain-block|ceiling).*paint|paint.*ceiling|ceiling.*paint/.test(text)) return 'paint';
  if (/caulk|re-caulk|grout|sealant/.test(text)) return 'caulk';
  if (/drywall|sheetrock|plaster|patch|repair.*drywall|drywall.*repair/.test(text)) return 'drywall';
  if (/soffit|f channel|vinyl soffit|insulation|re-insulate|reinsulate/.test(text)) return 'soffit';
  if (/trim|casing|molding|baseboard/.test(text)) return 'trim';
  return null;
}

const RESIDENTIAL_REPAIR_PRODUCTION_STANDARDS = Object.freeze({
  paint: {
    category: 'paint',
    operation: 'paint / stain block',
    unit: 'sqft',
    setupHours: 0,
    productionRate: null,
    productionRateUnit: 'sqft/hr',
    minimumTaskHours: 0.5,
    materialAllowanceMethod: 'none',
    notes: 'Requires approved company production standard before estimating.',
    version: 'pending-company-rate',
    source: 'pending_company_rate',
    status: 'needs_company_rate'
  },
  drywall: {
    category: 'drywall',
    operation: 'drywall repair',
    unit: 'sqft',
    setupHours: 0,
    productionRate: null,
    productionRateUnit: 'sqft/hr',
    minimumTaskHours: 0.5,
    materialAllowanceMethod: 'none',
    notes: 'Requires approved company production standard before estimating.',
    version: 'pending-company-rate',
    source: 'pending_company_rate',
    status: 'needs_company_rate'
  },
  caulk: {
    category: 'caulk',
    operation: 'caulk / grout cleanup',
    unit: 'lf',
    setupHours: 0,
    productionRate: null,
    productionRateUnit: 'lf/hr',
    minimumTaskHours: 0.5,
    materialAllowanceMethod: 'none',
    notes: 'Requires approved company production standard before estimating.',
    version: 'pending-company-rate',
    source: 'pending_company_rate',
    status: 'needs_company_rate'
  },
  soffit: {
    category: 'soffit',
    operation: 'soffit / f-channel / insulation',
    unit: 'lf',
    setupHours: 0,
    productionRate: null,
    productionRateUnit: 'lf/hr',
    minimumTaskHours: 0.5,
    materialAllowanceMethod: 'none',
    notes: 'Requires approved company production standard before estimating.',
    version: 'pending-company-rate',
    source: 'pending_company_rate',
    status: 'needs_company_rate'
  },
  trim: {
    category: 'trim',
    operation: 'trim / casing / baseboard',
    unit: 'lf',
    setupHours: 0,
    productionRate: null,
    productionRateUnit: 'lf/hr',
    minimumTaskHours: 0.5,
    materialAllowanceMethod: 'none',
    notes: 'Requires approved company production standard before estimating.',
    version: 'pending-company-rate',
    source: 'pending_company_rate',
    status: 'needs_company_rate'
  }
});

const RESIDENTIAL_REPAIR_MINIMUM_PROJECT_LABOR_HOURS = 2;

function normalizeWorkAreaCategory(item){
  if (!item || typeof item !== 'object') return 'general';
  const direct = item.category || item.operation || inferRepairCategoryFromDescription(item.desc || '') || 'general';
  return String(direct).toLowerCase().trim() || 'general';
}

function getCompanyLaborRate(companyLaborRate){
  const numericValue = Number(companyLaborRate ?? 85);
  return Number.isFinite(numericValue) && numericValue > 0 ? numericValue : 85;
}

function getResidentialRepairProductionStandard(category){
  const normalizedKey = normalizeWorkAreaCategory({ category: category || '' });
  const standard = RESIDENTIAL_REPAIR_PRODUCTION_STANDARDS[normalizedKey];
  if (standard) return { ...standard };
  return {
    category: String(category || 'general').toLowerCase(),
    operation: String(category || 'general').toLowerCase(),
    unit: 'ea',
    setupHours: 0,
    productionRate: null,
    productionRateUnit: 'unit/hr',
    minimumTaskHours: 0,
    materialAllowanceMethod: 'none',
    notes: 'Requires approved company production standard before estimating.',
    version: 'pending-company-rate',
    source: 'pending_company_rate',
    status: 'needs_company_rate'
  };
}

function calculateResidentialRepairLabor(item, companyLaborRate){
  const rate = getCompanyLaborRate(companyLaborRate);
  const productionStandard = item && item.productionStandard ? { ...item.productionStandard } : getResidentialRepairProductionStandard(item && item.category);
  const quantity = Number(item && (item.quantity ?? item.qty ?? 0));

  if (!productionStandard || productionStandard.status === 'needs_company_rate' || !Number.isFinite(quantity) || quantity <= 0) {
    return {
      quantity: Number.isFinite(quantity) ? quantity : 0,
      unit: item && item.unit ? normalizeMaterialUnit(String(item.unit)) || item.unit : '',
      laborHours: 0,
      laborCost: 0,
      companyLaborRate: rate,
      status: productionStandard && productionStandard.status === 'needs_company_rate' ? 'needs_company_rate' : 'no_quantity',
      productionStandard: productionStandard || getResidentialRepairProductionStandard(item && item.category)
    };
  }

  const setupHours = Number(productionStandard.setupHours || 0);
  const productionRate = Number(productionStandard.productionRate);
  const minimumTaskHours = Number(productionStandard.minimumTaskHours || 0);
  const baseLaborHours = Number.isFinite(productionRate) && productionRate > 0
    ? setupHours + (quantity / productionRate)
    : setupHours;

  const laborHours = Math.max(baseLaborHours, minimumTaskHours);
  const laborCost = Number((laborHours * rate).toFixed(2));

  return {
    quantity: quantity,
    unit: item && item.unit ? normalizeMaterialUnit(String(item.unit)) || item.unit : '',
    laborHours: Number(laborHours.toFixed(2)),
    laborCost: laborCost,
    companyLaborRate: rate,
    status: 'approved',
    productionStandard: productionStandard
  };
}

function calculateResidentialRepairProjectMinimum(lineItems, companyLaborRate, minimumProjectHours){
  const items = Array.isArray(lineItems) ? lineItems.map(function(item){ return { ...item }; }) : [];
  const minHours = Number(minimumProjectHours ?? RESIDENTIAL_REPAIR_MINIMUM_PROJECT_LABOR_HOURS);
  const totalCalculatedLaborHours = items.reduce(function(sum, item){
    return sum + Number(item && item.laborHours ? item.laborHours : 0);
  }, 0);

  const projectLaborHours = totalCalculatedLaborHours < minHours ? minHours : totalCalculatedLaborHours;

  return {
    totalCalculatedLaborHours: Number(totalCalculatedLaborHours.toFixed(2)),
    projectLaborHours: Number(projectLaborHours.toFixed(2)),
    minimumApplied: totalCalculatedLaborHours < minHours,
    laborCost: Number((projectLaborHours * getCompanyLaborRate(companyLaborRate)).toFixed(2)),
    minHours: Number(minHours.toFixed(2)),
    lineItems: items
  };
}

function calculateResidentialRepairPricing(item, companyLaborRate, markupPercent){
  const rate = getCompanyLaborRate(companyLaborRate);
  const markup = Number(markupPercent ?? 0);
  const standard = item && item.productionStandard ? { ...item.productionStandard } : getResidentialRepairProductionStandard(item && item.category);

  if (!item || typeof item !== 'object') {
    return { status: 'needs_company_rate', laborHours: 0, laborCost: 0, materialCost: 0, baseCost: 0, markupAmount: 0, finalTotal: 0, productionStandard: standard };
  }

  if (standard.status === 'needs_company_rate') {
    return {
      status: 'needs_company_rate',
      reason: 'requires approved company production rate',
      laborHours: 0,
      laborCost: 0,
      materialCost: Number((Array.isArray(item.materials) ? item.materials.reduce(function(sum, material){ return sum + (Number(material.qty || 0) * Number(material.unitCost || 0)); }, 0) : 0).toFixed(2)),
      baseCost: 0,
      markupPct: markup,
      markupAmount: 0,
      finalTotal: 0,
      companyLaborRate: rate,
      productionStandard: standard
    };
  }

  const labor = calculateResidentialRepairLabor(item, rate);
  const materialCost = Array.isArray(item.materials)
    ? item.materials.reduce(function(sum, material){
        return sum + (Number(material.qty || 0) * Number(material.unitCost || 0));
      }, 0)
    : 0;
  const baseCost = Number((materialCost + labor.laborCost).toFixed(2));
  const markupAmount = Number((baseCost * (markup / 100)).toFixed(2));
  const finalTotal = Number((baseCost + markupAmount).toFixed(2));

  return {
    status: 'approved',
    quantity: Number(item.quantity ?? item.qty ?? 0),
    unit: item.unit || '',
    laborHours: labor.laborHours,
    laborCost: labor.laborCost,
    materialCost: Number(materialCost.toFixed(2)),
    baseCost: baseCost,
    markupPct: markup,
    markupAmount: markupAmount,
    finalTotal: finalTotal,
    companyLaborRate: rate,
    productionStandard: standard
  };
}

function applyResidentialRepairQuantityProvenance(items){
  if (!Array.isArray(items)) return items;

  return items.map(function(item){
    if (!item || typeof item !== 'object') return item;

    const explicitSource = String(item.source || '').toLowerCase();
    const authoritativeQty = Number(item.authoritativeQty ?? item.metadata?.authoritativeQty ?? 0);
    const authoritySource = String(item.metadata?.authoritativeQuantitySource || item.authoritativeQuantitySource || '').toLowerCase();

    if (explicitSource === 'customer' || explicitSource === 'derived' || explicitSource === 'ai_assumption') {
      item.source = explicitSource;
    } else if (authoritySource === 'customer') {
      item.source = 'customer';
    } else if (authoritySource === 'derived') {
      item.source = 'derived';
    } else {
      item.source = 'ai_assumption';
    }

    const shouldUseCustomerQuantity = (item.source === 'customer' || authoritySource === 'customer') && Number.isFinite(authoritativeQty) && authoritativeQty > 0;

    if (shouldUseCustomerQuantity) {
      item.qty = Number(authoritativeQty.toFixed(2));
      const authoritativeUnit = normalizeMaterialUnit(String(item.authoritativeUnit || item.metadata?.authoritativeUnit || item.unit || ''));
      if (authoritativeUnit) item.unit = authoritativeUnit;
      item.metadata = item.metadata || {};
      item.metadata.authoritativeQuantitySource = 'customer';
    }

    if (Array.isArray(item.materials)) {
      item.materials = item.materials.map(function(material){
        if (!material || typeof material !== 'object') return material;
        if (shouldUseCustomerQuantity) {
          material.qty = Number(authoritativeQty.toFixed(2));
          const authoritativeUnit = normalizeMaterialUnit(String(item.authoritativeUnit || item.metadata?.authoritativeUnit || item.unit || ''));
          if (authoritativeUnit) material.unit = authoritativeUnit;
        }
        return material;
      });
    }

    return item;
  });
}

function buildResidentialRepairProjectSummary(items){
  if (!Array.isArray(items)) return '';
  const workAreaSummary = items.map(function(item){
    if (!item || typeof item !== 'object') return null;
    const location = String(item.location || item.room || item.area || 'General').trim() || 'General';
    const operation = String(item.operation || inferRepairCategoryFromDescription(item.desc || '') || item.category || 'Repair').trim() || 'Repair';
    return location + ' - ' + operation;
  }).filter(Boolean);

  const unique = Array.from(new Set(workAreaSummary));
  return unique.join('; ');
}

function canonicalRepairPriceForItem(item){
  if (!item || typeof item !== 'object') return null;
  return null;
}

function parseExplicitMeasurementValue(value, fallbackUnit){
  if (value === null || value === undefined || value === '') return null;
  const normalized = String(value).trim();
  if (!normalized) return null;

  const patterns = [
    /(\d+(?:\.\d+)?)\s*(?:ft|feet|foot|')\s*(?:x|by)\s*(\d+(?:\.\d+)?)\s*(?:ft|feet|foot|')/gi,
    /(\d+(?:\.\d+)?)\s*(?:in|inch|inches|")\s*(?:x|by)\s*(\d+(?:\.\d+)?)\s*(?:in|inch|inches|")/gi,
    /(\d+(?:\.\d+)?)\s*(?:ft|feet|foot|')/gi
  ];

  for (let i = 0; i < patterns.length; i++) {
    const match = normalized.match(patterns[i]);
    if (!match || !match[0]) continue;
    const parts = match[0].match(/\d+(?:\.\d+)?/g) || [];
    if (!parts.length) continue;
    if (parts.length >= 2) {
      const left = Number(parts[0]);
      const right = Number(parts[1]);
      const isInches = /in|inch|"/.test(match[0]);
      const width = isInches ? (left / 12) : left;
      const height = isInches ? (right / 12) : right;
      return { qty: Number((width * height).toFixed(2)), unit: 'sqft', source: 'measurement' };
    }
    const single = Number(parts[0]);
    return { qty: Number(single.toFixed(2)), unit: fallbackUnit || 'lf', source: 'measurement' };
  }

  return null;
}

function buildNormalizedWorkAreaIdentity(item){
  if (!item || typeof item !== 'object') return 'unknown';
  const desc = (item.desc || '').trim();
  const location = (item.location || item.room || item.area || item.zone || item.category || 'general').toString().trim() || 'general';
  const operation = inferRepairCategoryFromDescription(desc) || (item.operation || item.category || 'general').toString().trim() || 'general';
  const qty = Number(item.authoritativeQty ?? item.metadata?.authoritativeQty ?? item.qty ?? 0);
  const unit = normalizeMaterialUnit(String(item.authoritativeUnit || item.unit || '')) || 'ea';
  return [location.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), operation.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), Number.isFinite(qty) ? String(Number(qty.toFixed(2))) : '0', unit.toLowerCase()].join('|');
}

function applyAuthoritativeQuantityProtection(items, sourceText){
  if (!Array.isArray(items)) return items;

  items.forEach(function(item){
    if (!item || typeof item !== 'object') return;
    const desc = (item.desc || '').toString();
    const explicitMeasurement = parseExplicitMeasurementValue(desc + ' ' + (sourceText || ''), 'lf');
    const authoritativeQty = Number(item.authoritativeQty ?? item.metadata?.authoritativeQty ?? (explicitMeasurement && explicitMeasurement.qty) ?? item.qty ?? 0);
    const authoritativeUnit = String(item.authoritativeUnit || item.metadata?.authoritativeUnit || (explicitMeasurement && explicitMeasurement.unit) || item.unit || '');

    if (!Number.isFinite(authoritativeQty) || authoritativeQty <= 0) return;

    item.metadata = item.metadata || {};
    item.metadata.authoritativeQty = Number(authoritativeQty.toFixed(2));
    item.metadata.authoritativeUnit = normalizeMaterialUnit(authoritativeUnit) || normalizeMaterialUnit(item.unit) || 'ea';
    item.metadata.authoritativeQuantitySource = item.metadata.authoritativeQuantitySource || 'customer-or-measurement';

    const currentQty = Number(item.qty || 0);
    if (Number.isFinite(currentQty) && currentQty > 0 && Math.abs(currentQty - authoritativeQty) > 0.001) {
      console.warn('AUTHORITATIVE_QUANTITY_PROTECTION', {
        desc: desc,
        authoritativeQty: Number(authoritativeQty.toFixed(2)),
        currentQty: Number(currentQty.toFixed(2)),
        unit: item.metadata.authoritativeUnit,
        source: 'customer-or-measurement'
      });
      item.qty = Number(authoritativeQty.toFixed(2));
      item.unit = item.metadata.authoritativeUnit;
    }
  });

  return items;
}

function generateBaselineExclusionsForScope(scopeText){
  if (!scopeText) return [];
  const text = String(scopeText).toLowerCase();
  const exclusions = [];

  const addIf = function(value, matcher){
    if (matcher && matcher.test(text)) {
      exclusions.push(value);
    }
  };

  addIf('Concealed framing, substrate damage, or hidden structural issues beyond the visible repair area.', /repair|drywall|patch|soffit|ceiling|paint|caulk|insulation|water spot|stain block|grout|seam/);
  addIf('Mold remediation or moisture/water-source correction beyond the identified visible scope.', /mold|water|moisture|stain|caulk|soffit|insulation|bathroom|wet|leak/);
  addIf('Repair of the underlying water source, plumbing, or leak condition unless specifically included in the scope.', /water|plumbing|leak|moisture|bathroom|shower|tub|caulk|insulation/);
  addIf('Specialty paint, color matching, or finish upgrades beyond normal matching and standard repaint work.', /paint|repaint|ceiling|color|finish/);
  addIf('Concealed damage discovered behind soffit, insulation, or wall/ceiling assemblies during removal or repair.', /soffit|insulation|ceiling|drywall|hidden|concealed|repair/);
  addIf('Abnormal or hazardous material disposal, including asbestos, lead paint, or other regulated material handling.', /asbestos|lead|hazardous|dispose|disposal|remediation|mold/);

  return Array.from(new Set(exclusions));
}

function normalizeBrianTillerFixture(){
  const scope = [
    { location: 'Laundry Room', desc: 'Stain block approximately 2\' x 2\' water spot and repaint entire 15\' x 12\' ceiling', qty: 180, unit: 'sqft', operation: 'paint', authoritativeQty: 180, authoritativeUnit: 'sqft' },
    { location: 'Bay Window / Soffit', desc: 'Install F channel and vinyl soffit underneath bay window, remove existing insulation, re-insulate', qty: 18, unit: 'lf', operation: 'soffit', authoritativeQty: 18, authoritativeUnit: 'lf' },
    { location: 'Bathroom', desc: 'Remove/clean old grout/caulk around bathtub/shower fixtures, re-caulk', qty: 20, unit: 'lf', operation: 'caulk', authoritativeQty: 20, authoritativeUnit: 'lf' },
    { location: 'Bathroom', desc: 'Repair drywall approximately 6\' x 10\'', qty: 60, unit: 'sqft', operation: 'drywall', authoritativeQty: 60, authoritativeUnit: 'sqft' },
    { location: 'Bathroom', desc: 'Repaint strip approximately 8\' x 6\" wide', qty: 4, unit: 'sqft', operation: 'paint', authoritativeQty: 4, authoritativeUnit: 'sqft' },
    { location: 'Master Closet', desc: 'Repair seam approximately 3\' x 3\', stain block repaired area, repaint entire 12\' x 15\' ceiling', qty: 180, unit: 'sqft', operation: 'paint', authoritativeQty: 180, authoritativeUnit: 'sqft' }
  ];

  const normalized = scope.map(function(item){
    return {
      location: item.location,
      desc: item.desc,
      qty: Number(item.qty),
      unit: item.unit,
      operation: item.operation,
      metadata: {
        authoritativeQty: Number(item.authoritativeQty),
        authoritativeUnit: item.authoritativeUnit,
        authoritativeQuantitySource: 'customer'
      }
    };
  });

  const workAreaIds = normalized.map(function(item){ return buildNormalizedWorkAreaIdentity(item); });
  const exclusions = generateBaselineExclusionsForScope(normalized.map(function(item){ return item.desc; }).join(' '));
  const summary = normalized.map(function(item){ return item.location + ' ' + item.operation; }).join('; ');

  return {
    workAreas: normalized,
    workAreaIds: workAreaIds,
    exclusions: exclusions,
    summary: summary,
    quantities: {
      laundryCeiling: 180,
      soffit: 18,
      bathroomCaulk: 20,
      bathroomDrywallRepair: 60,
      masterClosetCeiling: 180
    },
    locations: normalized.map(function(item){ return item.location; })
  };
}

function makeBrianTillerRegressionFixture(){
  return normalizeBrianTillerFixture().workAreas.map(function(item){ return { ...item, materials: [], equipmentOrSubCost: 0, laborHours: 0, category: item.operation }; });
}

function resolveCanonicalMaterialIdentity(description){
  const normalized = normalizeMaterialDescription(description);
  if (!normalized) return null;

  const hasVagueGaugeWording = /(various gauge|various gauges|multiple gauges|mixed gauges|average per day|electrical wire|romex various|wire various)/.test(normalized);
  if (hasVagueGaugeWording) return null;

  const explicit12Gauge2Conductor = /(nm b|romex|wire|electrical).*12.*2|12.*2.*(nm b|romex|wire|electrical)|12.*gauge.*2.*conductor.*(nm b|romex|wire)|12.*gauge.*2.*(nm b|romex|wire)/.test(normalized);
  const explicit14Gauge2Conductor = /(nm b|romex|wire|electrical).*14.*2|14.*2.*(nm b|romex|wire|electrical)|14.*gauge.*2.*conductor.*(nm b|romex|wire)|14.*gauge.*2.*(nm b|romex|wire)/.test(normalized);

  if (explicit12Gauge2Conductor && !/14/.test(normalized)) return 'nm-b 12/2';
  if (explicit14Gauge2Conductor && !/12/.test(normalized)) return 'nm-b 14/2';

  const directMatch = Object.keys(MATERIAL_PRICE_CATALOG).find(function(key){
    return normalizeMaterialDescription(key) === normalized;
  });
  if (directMatch) return directMatch;

  for (const [key, entry] of Object.entries(MATERIAL_PRICE_CATALOG)) {
    const aliases = Array.isArray(entry && entry.aliases) ? entry.aliases : [];
    if (aliases.some(function(alias){ return normalizeMaterialDescription(alias) === normalized; })) {
      return key;
    }
  }

  return null;
}

function resolveCatalogMaterialKey(description){
  const canonicalKey = resolveCanonicalMaterialIdentity(description);
  if (canonicalKey) return canonicalKey;

  const normalized = normalizeMaterialDescription(description);
  if (!normalized) return null;

  const directMatch = Object.keys(MATERIAL_PRICE_CATALOG).find(function(key){
    return normalizeMaterialDescription(key) === normalized;
  });
  if (directMatch) return directMatch;

  for (const [key, entry] of Object.entries(MATERIAL_PRICE_CATALOG)) {
    const aliases = Array.isArray(entry && entry.aliases) ? entry.aliases : [];
    if (aliases.some(function(alias){ return normalizeMaterialDescription(alias) === normalized; })) {
      return key;
    }
  }

  return null;
}

function applyAuthoritativeMaterialPricing(parsed){
  if (!parsed || !Array.isArray(parsed.lineItems)) return parsed;

  parsed.lineItems.forEach(function(li){
    if (!li) return;
    const materialList = Array.isArray(li.materials)
      ? li.materials
      : (li.aiBreakdown && Array.isArray(li.aiBreakdown.materials) ? li.aiBreakdown.materials : null);
    if (!materialList) return;

    if (!Array.isArray(li.materials) && materialList) {
      li.materials = materialList;
    }

    const repairFallback = canonicalRepairPriceForItem(li);
    if (repairFallback && !li.metadata?.authoritativeQty) {
      li.materials = li.materials.length ? li.materials : [{
        desc: li.desc || 'Repair material',
        qty: Number(li.qty || 0),
        unit: repairFallback.unit,
        unitCost: repairFallback.unitCost,
        primary: true,
        quantityBasis: 'ai-estimated',
        basisPerUnit: null
      }];
      li.materials.forEach(function(material){
        if (!material || typeof material !== 'object') return;
        material.unitCost = repairFallback.unitCost;
        if (material.qty === undefined || material.qty === null || Number(material.qty) <= 0) {
          material.qty = Number(li.qty || 0);
        }
        material.unit = normalizeMaterialUnit(material.unit) || repairFallback.unit;
      });
      return;
    }

    li.materials.forEach(function(material){
      if (!material || typeof material !== 'object') return;
      const originalUnitCost = Number(material.unitCost);
      const rawDescription = material.desc || '';
      const canonicalKey = resolveCanonicalMaterialIdentity(rawDescription);
      const catalogKey = canonicalKey || resolveCatalogMaterialKey(rawDescription);
      const canonicalIdentityResolved = !!canonicalKey;

      if (!catalogKey) {
        console.log('MATERIAL_PRICE_DIAGNOSTIC', {
          rawDescription: rawDescription,
          canonicalKey: canonicalKey || null,
          canonicalIdentityResolved: canonicalIdentityResolved,
          description: rawDescription,
          materialUnit: material.unit || null,
          catalogUnit: null,
          aiOriginalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
          finalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
          source: 'ai-fallback'
        });
        return;
      }

      const catalogEntry = MATERIAL_PRICE_CATALOG[catalogKey];
      const materialUnit = normalizeMaterialUnit(material.unit);
      const catalogUnit = normalizeMaterialUnit(catalogEntry.unit);

      if (!materialUnit) {
        console.log('MATERIAL_PRICE_DIAGNOSTIC', {
          rawDescription: rawDescription,
          canonicalKey: canonicalKey || null,
          canonicalIdentityResolved: canonicalIdentityResolved,
          description: rawDescription,
          materialUnit: material.unit || null,
          catalogUnit: catalogUnit,
          aiOriginalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
          finalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
          source: 'ai-fallback-unit-missing'
        });
        return;
      }

      if (!catalogUnit) {
        console.log('MATERIAL_PRICE_DIAGNOSTIC', {
          rawDescription: rawDescription,
          canonicalKey: canonicalKey || null,
          canonicalIdentityResolved: canonicalIdentityResolved,
          description: rawDescription,
          materialUnit: material.unit || null,
          catalogUnit: null,
          aiOriginalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
          finalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
          source: 'ai-fallback'
        });
        return;
      }

      if (materialUnit !== catalogUnit) {
        console.log('MATERIAL_PRICE_DIAGNOSTIC', {
          rawDescription: rawDescription,
          canonicalKey: canonicalKey || null,
          canonicalIdentityResolved: canonicalIdentityResolved,
          description: rawDescription,
          materialUnit: material.unit || null,
          catalogUnit: catalogUnit,
          aiOriginalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
          finalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
          source: 'ai-fallback-unit-mismatch'
        });
        return;
      }

      const finalUnitCost = Number(catalogEntry.unitCost);
      material.unitCost = finalUnitCost;
      console.log('MATERIAL_PRICE_DIAGNOSTIC', {
        rawDescription: rawDescription,
        canonicalKey: canonicalKey || null,
        canonicalIdentityResolved: canonicalIdentityResolved,
        description: rawDescription,
        materialUnit: material.unit || null,
        catalogUnit: catalogUnit,
        aiOriginalUnitCost: Number.isFinite(originalUnitCost) ? originalUnitCost : null,
        finalUnitCost: finalUnitCost,
        source: 'catalog'
      });
    });
  });

  return parsed;
}

function collectHistoryText(history){
  if (!Array.isArray(history)) return '';
  return history.map(function(entry){
    if (!entry) return '';
    if (typeof entry === 'string') return entry;
    if (typeof entry === 'object') {
      const parts = [];
      if (Array.isArray(entry.questions) && entry.questions.length) {
        parts.push(entry.questions.join(' '));
      }
      if (entry.question) parts.push(entry.question);
      if (entry.answer || entry.answer === 0) parts.push(String(entry.answer));
      if (entry.answers && Array.isArray(entry.answers) && entry.answers.length) {
        parts.push(entry.answers.join(' '));
      }
      if (parts.length) return parts.join(' ');
      return JSON.stringify(entry);
    }
    return String(entry);
  }).join(' ');
}

function hasAnswerToQuestion(history, matcher){
  if (!Array.isArray(history)) return false;
  return history.some(function(entry){
    if (!entry || typeof entry !== 'object') return false;
    const questionText = (Array.isArray(entry.questions) ? entry.questions.join(' ') : (entry.question || '')).toLowerCase();
    const answerText = (entry.answer !== undefined && entry.answer !== null) ? String(entry.answer) : '';
    if (!questionText || !answerText) return false;
    return matcher(questionText, answerText);
  });
}

function hasLaborDurationStatement(text){
  if (!text) return false;
  return /(\d+(?:\.\d+)?)\s+(?:additional\s+|more\s+)?(day|days|hour|hours|shift|shifts)\b/i.test(text);
}

function hasResolvedCrewOrLaborHoursFact(text, history){
  if (!text && !history) return false;

  if (Array.isArray(history) && history.length) {
    const crewResolved = hasAnswerToQuestion(history, function(questionText, answerText){
      return (/\bworkers?\b|\bcrew\b|\bteam\b|\bpeople\b/.test(questionText) && /\d+(?:\.\d+)?/.test(answerText));
    });
    const laborHoursResolved = hasAnswerToQuestion(history, function(questionText, answerText){
      return (/\blabor\s*hours?\b|\bman-hours?\b|\bhours?\b/.test(questionText) && /\d+(?:\.\d+)?/.test(answerText));
    });
    if (crewResolved || laborHoursResolved) return true;
  }

  if (!text) return false;
  const crewPatterns = [
    /\b(?:crew|workforce|team|workers?|laborers?|electricians?|technicians?|people)\b[^\n]{0,80}\b(?:of\s+)?\d+(?:\.\d+)?\b/i,
    /\b\d+(?:\.\d+)?\s+(?:workers?|laborers?|electricians?|technicians?|people|crew)\b/i,
    /\b(?:crew\s*size|worker\s*count|workers?\s*[:=])\s*\d+(?:\.\d+)?\b/i
  ];
  const laborHoursPatterns = [
    /\b(?:total\s+)?labor\s*hours?\b[^\n]{0,80}\b\d+(?:\.\d+)?\b/i,
    /\b\d+(?:\.\d+)?\s+(?:labor\s*hours?|man-hours?)\b/i,
    /\b(?:total\s+)?labor\s*hours?\s*[:=]\s*\d+(?:\.\d+)?\b/i
  ];
  return crewPatterns.some(function(pattern){ return pattern.test(text); }) ||
    laborHoursPatterns.some(function(pattern){ return pattern.test(text); });
}

function validateCOIntakeReadiness(payload){
  const questionHistory = payload && payload.questionContext && payload.questionContext.history;
  const promptText = [
    payload && payload.title,
    payload && payload.description,
    payload && payload.prompt,
    payload && payload.questionContext && payload.questionContext.originalPrompt,
    collectHistoryText(questionHistory)
  ].filter(function(item){ return typeof item === 'string' && item.trim(); }).join(' ');

  if (!hasLaborDurationStatement(promptText)) {
    return null;
  }
  if (hasResolvedCrewOrLaborHoursFact(promptText, questionHistory)) {
    return null;
  }

  const durationMatch = promptText.match(/(\d+(?:\.\d+)?)\s+(?:additional\s+|more\s+)?(day|days|hour|hours|shift|shifts)\b/i);
  const durationText = durationMatch ? durationMatch[1] + ' ' + durationMatch[2] : 'that duration';
  return {
    action: 'questions',
    questions: [
      'How many workers will be working for those ' + durationText + '?'
    ]
  };
}

function parseCrewSizeFromText(text){
  if (!text) return null;
  const patterns = [
    /(\d+(?:\.\d+)?)\s*(?:workers?|people|crew|men|man|electricians?|carpenters?|laborers?|plumbers?|painters?|drywallers?)\b/i,
    /(?:crew|team|workforce)\s*(?:of)?\s*(\d+(?:\.\d+)?)\b/i,
    /(?:workers?|people|crew|men|man)\s*[:=]\s*(\d+(?:\.\d+)?)\b/i
  ];
  for (let i = 0; i < patterns.length; i++) {
    const match = text.match(patterns[i]);
    if (match && match[1]) return Number(match[1]);
  }
  return null;
}

function parseDurationFromText(text){
  if (!text) return null;

  const patterns = [
    /(\d+(?:\.\d+)?)\s*(?:additional\s+|more\s+)(?:\d+(?:\.\d+)?\s*(?:-|to\s+)?\s*(?:hours?|hrs?|hr)\s*)?(day|days|shift|shifts|week|weeks)\b/i,
    /(\d+(?:\.\d+)?)\s*(?:\d+(?:\.\d+)?\s*(?:-|to\s+)?\s*(?:hours?|hrs?|hr)\s*)(day|days|shift|shifts|week|weeks)\b/i,
    /(\d+(?:\.\d+)?)\s*(?:additional\s+|more\s+)?(day|days|shift|shifts|week|weeks)\b/i,
    /(\d+(?:\.\d+)?)\s*(day|days|shift|shifts|week|weeks)\b/i,
    /(\d+(?:\.\d+)?)\s*(?:additional\s+|more\s+)?(hours?|hrs?)\b/i
  ];

  for (let i = 0; i < patterns.length; i++) {
    const match = text.match(patterns[i]);
    if (match && match[1]) {
      const value = Number(match[1]);
      const unit = (match[2] || match[1]).toLowerCase().replace(/^hrs?$/, 'hours');
      if (Number.isFinite(value) && value > 0) {
        return { value: value, unit: unit };
      }
    }
  }

  return null;
}

function parseTotalLaborHoursFromText(text){
  if (!text) return null;
  const patterns = [
    /(?:total\s+)?labor\s*hours?\s*(?:are|is|equals|=|:)\s*(\d+(?:\.\d+)?)\b/i,
    /(?:total\s+)?man-hours?\s*(?:are|is|equals|=|:)\s*(\d+(?:\.\d+)?)\b/i,
    /(\d+(?:\.\d+)?)\s*(?:total\s+)?labor\s*hours?\b/i,
    /(\d+(?:\.\d+)?)\s*(?:total\s+)?man-hours?\b/i,
    /(\d+(?:\.\d+)?)\s*(?:labor\s*hours?|man-hours?)\b/i,
    /(?:labor\s*hours?|man-hours?)\s*[:=]\s*(\d+(?:\.\d+)?)\b/i
  ];
  for (let i = 0; i < patterns.length; i++) {
    const match = text.match(patterns[i]);
    if (match && match[1]) return Number(match[1]);
  }
  return null;
}

function parseCrewSizeFromHistory(history){
  if (!Array.isArray(history)) return null;

  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    if (!entry || typeof entry !== 'object') continue;

    const questionParts = Array.isArray(entry.questions) ? entry.questions : [entry.question];
    const questionText = questionParts.filter(function(item){ return typeof item === 'string' && item.trim(); }).join(' ');
    const answerText = (entry.answer !== undefined && entry.answer !== null)
      ? String(entry.answer)
      : (Array.isArray(entry.answers) ? entry.answers.join(' ') : '');

    if (!questionText || !answerText) continue;
    if (!/\b(?:how\s+many|workers?|people|crew|team|personnel|electricians?|carpenters?|plumbers?|laborers?|technicians?|craftsmen?)\b/i.test(questionText)) continue;

    const match = answerText.match(/(\d+(?:\.\d+)?)/);
    if (match && match[1]) return Number(match[1]);
  }

  return null;
}

function buildAuthoritativeLaborFact(inputText, history){
  const historyText = collectHistoryText(history || []);
  const combinedText = [inputText, historyText].filter(function(item){ return typeof item === 'string' && item.trim(); }).join(' ');
  if (!combinedText) return { isResolved: false, totalHours: 0, crewSize: null, durationValue: null, durationUnit: null, source: 'contractor' };

  const crewSizeFromHistory = parseCrewSizeFromHistory(history || []);
  const totalLaborHours = parseTotalLaborHoursFromText(combinedText);
  const crewSize = crewSizeFromHistory !== null ? crewSizeFromHistory : parseCrewSizeFromText(combinedText);
  const duration = parseDurationFromText(combinedText);

  let finalHours = totalLaborHours;
  if (!finalHours && crewSize && duration && duration.value) {
    let multiplier = 8;
    if (/^(day|days)$/.test(duration.unit)) multiplier = 8;
    if (/^(hour|hours)$/.test(duration.unit)) multiplier = 1;
    if (/^(shift|shifts)$/.test(duration.unit)) multiplier = 8;
    if (/^(week|weeks)$/.test(duration.unit)) multiplier = 40;
    finalHours = crewSize * duration.value * multiplier;
  }

  const isResolved = !!(finalHours && Number.isFinite(finalHours) && finalHours > 0);
  return {
    isResolved: isResolved,
    totalHours: isResolved ? Number(finalHours.toFixed(2)) : 0,
    crewSize: crewSize ? Number(crewSize) : null,
    durationValue: duration ? Number(duration.value) : null,
    durationUnit: duration ? duration.unit : null,
    source: 'contractor'
  };
}

function applyAuthoritativeLaborInvariant(parsed, authoritativeLabor){
  if (!parsed || !parsed.lineItems || !Array.isArray(parsed.lineItems)) return parsed;
  if (!authoritativeLabor || !authoritativeLabor.isResolved || !authoritativeLabor.totalHours) return parsed;

  const targetHours = Number(authoritativeLabor.totalHours);
  const laborRows = parsed.lineItems.map(function(li, index){
    return { index, li };
  }).filter(function(entry){
    return entry.li && Number(entry.li.laborHours || 0) > 0;
  });

  const hourlyRow = parsed.lineItems.find(function(li){
    return li && /^(?:hours?|hrs?|h)$/i.test(String(li.unit || '').trim());
  });
  // Keep a dedicated hourly row authoritative, without changing material quantities.
  if (hourlyRow) {
    parsed.lineItems.forEach(function(li){ if (li) li.laborHours = li === hourlyRow ? targetHours : 0; });
    hourlyRow.qty = targetHours;
    return parsed;
  }
  if (!laborRows.length) return parsed;
  const currentTotal = laborRows.reduce(function(sum, entry){ return sum + Number(entry.li.laborHours || 0); }, 0);
  if (currentTotal <= 0) return parsed;
  if (laborRows.length === 1) {
    laborRows[0].li.laborHours = targetHours;
    return parsed;
  }

  let runningTotal = 0;
  laborRows.forEach(function(entry, rowIdx){
    const original = Number(entry.li.laborHours || 0);
    const share = currentTotal > 0 ? original / currentTotal : 0;
    const assigned = Number((targetHours * share).toFixed(2));
    entry.li.laborHours = rowIdx === laborRows.length - 1 ? Number((targetHours - runningTotal).toFixed(2)) : assigned;
    runningTotal += Number(entry.li.laborHours || 0);
  });


  return parsed;
}

function applyCOAuthoritativeLabor(parsed, authoritativeLabor){
  return applyAuthoritativeLaborInvariant(parsed, authoritativeLabor);
}

function alignLineItemQuantityToPrimaryMaterial(lineItem){
  if (!lineItem || typeof lineItem !== 'object') return lineItem;

  const authoritativeQty = Number(lineItem.authoritativeQty ?? lineItem.metadata?.authoritativeQty ?? 0);
  if (Number.isFinite(authoritativeQty) && authoritativeQty > 0) {
    lineItem.qty = Number(authoritativeQty.toFixed(2));
    if (lineItem.metadata && lineItem.metadata.authoritativeUnit) {
      lineItem.unit = normalizeMaterialUnit(lineItem.metadata.authoritativeUnit) || lineItem.unit;
    }
    return lineItem;
  }

  const materials = Array.isArray(lineItem.aiBreakdown && lineItem.aiBreakdown.materials)
    ? lineItem.aiBreakdown.materials
    : (Array.isArray(lineItem.materials) ? lineItem.materials : []);

  if (!materials.length) return lineItem;

  const primaryCandidates = materials.filter(function(material){
    return material && typeof material === 'object' && material.primary === true;
  });

  const candidate = primaryCandidates.length === 1
    ? primaryCandidates[0]
    : (materials.length === 1 ? materials[0] : null);

  if (!candidate || typeof candidate !== 'object') return lineItem;

  const materialQty = Number(candidate.qty);
  const lineQty = Number(lineItem.qty);
  const materialUnit = normalizeMaterialUnit(candidate.unit);
  const lineUnit = normalizeMaterialUnit(lineItem.unit);

  if (!Number.isFinite(materialQty) || materialQty <= 0) return lineItem;
  if (!materialUnit || !lineUnit) return lineItem;
  if (materialUnit !== lineUnit) return lineItem;
  if (!Number.isFinite(lineQty) || lineQty <= 0) return lineItem;

  if (primaryCandidates.length > 1) return lineItem;

  lineItem.qty = materialQty;
  lineItem.unit = materialUnit;
  return lineItem;
}

function normalizeAIGenerated(parsed, laborRate, markup){
  if(!parsed || !Array.isArray(parsed.lineItems)) throw new Error('AI response must contain a lineItems array');
  return parsed.lineItems.map(function(li, idx){
    const authoritativeQty = Number(li.authoritativeQty ?? li.metadata?.authoritativeQty ?? 0);
    if (Number.isFinite(authoritativeQty) && authoritativeQty > 0) {
      li.qty = Number(authoritativeQty.toFixed(2));
      li.unit = normalizeMaterialUnit(String(li.authoritativeUnit || li.metadata?.authoritativeUnit || li.unit || '')) || li.unit;
    }

    if(!li.hasOwnProperty('materials') || !Array.isArray(li.materials)){
      throw new Error('lineItems['+idx+'] missing required "materials" array (use [] when no materials apply)');
    }
    if(!li.hasOwnProperty('qty') || !Number.isFinite(Number(li.qty))){
      throw new Error('lineItems['+idx+'] missing or invalid numeric "qty"');
    }
    if(!li.hasOwnProperty('laborHours') || !Number.isFinite(Number(li.laborHours))){
      throw new Error('lineItems['+idx+'] missing or invalid numeric "laborHours" (use 0 when none)');
    }
    if(!li.hasOwnProperty('equipmentOrSubCost') || !Number.isFinite(Number(li.equipmentOrSubCost))){
      throw new Error('lineItems['+idx+'] missing or invalid numeric "equipmentOrSubCost" (use 0 when none)');
    }
    var materials = li.materials;
    for(var mi=0; mi<materials.length; mi++){
      var m = materials[mi];
      if(!m || typeof m !== 'object'){
        throw new Error('lineItems['+idx+'].materials['+mi+'] must be an object');
      }
      if(!m.hasOwnProperty('qty') || !Number.isFinite(Number(m.qty))){
        throw new Error('lineItems['+idx+'].materials['+mi+'] missing or invalid numeric "qty"');
      }
      if(!m.hasOwnProperty('unitCost') || !Number.isFinite(Number(m.unitCost))){
        throw new Error('lineItems['+idx+'].materials['+mi+'] missing or invalid numeric "unitCost"');
      }
      if (Number.isFinite(authoritativeQty) && authoritativeQty > 0 && Number(m.qty) !== authoritativeQty) {
        console.warn('AUTHORITATIVE_QUANTITY_PROTECTION::material_conflict', {
          lineItem: li.desc,
          authoritativeQty: authoritativeQty,
          materialQty: Number(m.qty),
          materialDesc: m.desc
        });
        m.qty = Number(authoritativeQty.toFixed(2));
      }
    }
    var materialCost = materials.reduce(function(s,m){
      return s + (Number(m.qty) * Number(m.unitCost));
    },0);
    var laborHours = Number(li.laborHours);
    var laborCost = _round2(laborHours * (Number(laborRate)||0));
    var equipmentOrSubCost = Number(li.equipmentOrSubCost);
    var baseCost = _round2(materialCost + laborCost + equipmentOrSubCost);
    var qty = Number(li.qty);
    var unitCost = qty>0? _round2(baseCost/qty) : _round2(baseCost);
    var total = baseCost;
    return {
      category: li.category || '',
      desc: li.desc || '',
      qty: qty,
      unit: li.unit || '',
      unitCost: unitCost,
      total: total,
      markup: Number(markup)||0,
      aiBreakdown: {
        materials: materials,
        laborHours: laborHours,
        equipmentOrSubCost: equipmentOrSubCost,
        assumptions: (li.metadata && li.metadata.assumptions) || ''
      }
    };
  });
}

const corsOptions = {
  origin: [
    "https://spence-contracting--phillip95.replit.app",
    "https://app.getcontractordesk.com",
    "https://getcontractordesk.com",
    /\.replit\.app$/,
    /\.replit\.dev$/,
    "http://localhost:5000",
  ],
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type"],
  credentials: false,
};

app.options(/.*/, cors(corsOptions));
app.use(cors(corsOptions));
require('./lib/stripeSandbox').installStripeSandbox(app);
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/build-info", function (req, res) {
  res.json({
    app: "Contractor Desk",
    environment: APP_BUILD_INFO.environment,
    branch: APP_BUILD_INFO.branch,
    commit: APP_BUILD_INFO.commit,
    buildId: APP_BUILD_INFO.buildId,
    generatedAt: APP_BUILD_INFO.generatedAt,
    source: APP_BUILD_INFO.source,
    host: req.headers.host || "unknown"
  });
});

async function dailyLogHandler(req, res) {
  const apiKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({ error: "OPENAI_API_KEY is not configured." });
  }

  const daily = req.body || {};
  const date = daily.date || "";
  const weather = daily.weather || "";
  const crew = daily.crew || "";
  const workCompleted = daily.workCompleted || "";
  const issues = daily.issues || "";
  const projectContext = daily.projectContext || {};

  const prompt = [
    "You are a construction site foreman writing a concise daily log entry.",
    "Use only the facts supplied below.",
    "Do not invent work, crew, weather, delays, status, categories, recommendations, schedules, actions, or future tasks.",
    "Do not add assistant conversation, questions, project-management language, or unrelated project details.",
    "Polish grammar and tighten wording while preserving the substance of the contractor-entered facts.",
    "Only rewrite the Work Completed section.",
    "",
    "Date: " + date,
    "Weather: " + weather,
    "Crew on Site: " + crew,
    "Work Completed: " + workCompleted,
    "Issues / Delays: " + issues,
    "Project context: " + JSON.stringify(projectContext)
  ].join("\n");

  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + apiKey,
      },
      body: JSON.stringify({
        model: "gpt-4.1",
        max_tokens: 200,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "Return only valid JSON with one key named workCompleted. The value must be a concise, fact-only Work Completed summary. Do not include assistant text, questions, schedules, recommendations, invented facts, project status, categories, or unrelated project details." },
          { role: "user", content: prompt }
        ],
      }),
    });

    const responseText = await response.text();
    if (!response.ok) {
      return res.status(response.status === 401 ? 503 : 502).json({ error: response.status === 401 ? "ai_authentication_failed" : "ai_provider_failed", message: "Daily log OpenAI request failed. No log changes were applied.", provider: "openai", providerStatus: response.status });
    }

    let data;
    try {
      data = responseText ? JSON.parse(responseText) : {};
    } catch (parseErr) {
      return res.status(500).json({ error: "Daily log AI returned invalid JSON", detail: responseText.slice(0, 200) });
    }

    const contentText = data && data.choices && data.choices[0] && data.choices[0].message && typeof data.choices[0].message.content === "string" ? data.choices[0].message.content : "";
    if (!contentText) {
      return res.status(500).json({ error: "Daily log AI returned no text" });
    }

    const cleanedText = contentText.trim().replace(/^```json\s*/i, "").replace(/\s*```\s*$/i, "").trim();
    let parsed;
    try {
      parsed = JSON.parse(cleanedText);
    } catch (err) {
      return res.status(500).json({ error: "Daily log AI returned non-JSON content", detail: cleanedText.slice(0, 200) });
    }

    if (!parsed || typeof parsed.workCompleted !== "string" || !parsed.workCompleted.trim()) {
      return res.status(500).json({ error: "Daily log AI missing workCompleted field" });
    }

    return res.json({ workCompleted: parsed.workCompleted.trim() });
  } catch (err) {
    console.error("[AI DAILY LOG] failed", err);
    return res.status(500).json({ error: err && err.message ? err.message : "Daily log AI failed" });
  }
}

async function estimateHandler(req, res) {
  const routeStart = Date.now();
  const contentLength = req.headers && req.headers['content-length'] ? req.headers['content-length'] : null;
  const messageCount = Array.isArray(req.body && req.body.messages) ? req.body.messages.length : 0;
  console.log("[AI ESTIMATE SERVER] request received", {
    ts: new Date().toISOString(),
    contentLength: contentLength,
    messageCount: messageCount,
    bodySizeBytes: req.body && typeof req.body === 'object' ? JSON.stringify(req.body).length : (typeof req.body === 'string' ? Buffer.byteLength(req.body) : 0)
  });
  try {
    try {
      console.log("STEP 2 - Request body parsed", { hasBody: !!req.body, bodyKeys: req.body ? Object.keys(req.body) : [] });
    } catch (err) {
      console.error("STEP 2 ERROR - Request body parse failed", err);
      if (err && err.stack) {
        console.error(err.stack);
      }
      throw err;
    }

    let body;
    try {
      body = req.body || {};
      const mode = body.mode || "passthrough";
      const isEstimateIntakeRequest = mode === "estimate-intake";
      const isCOIntakeRequest = mode === "change-order-intake";
      const isIntakeRequest = isEstimateIntakeRequest || isCOIntakeRequest;
      const isEstimateRequest = mode === "estimate" || mode === "estimate-generate" || mode === "estimate-exclusions";
      const isChangeOrderGenerateRequest = mode === "change-order-generate";

      const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();
      console.log("STEP 3 - Internal mode determined", {
        mode,
        isIntakeRequest,
        isEstimateIntakeRequest,
        isCOIntakeRequest,
        isEstimateRequest,
        isChangeOrderGenerateRequest,
        provider: "openai"
      });

      if (!openaiKey) {
        console.error("[/api/estimate] Provider configuration error: OPENAI_API_KEY missing for estimator/change-order route.");
        return res.status(503).json({
          error: "OPENAI_API_KEY is not configured for the estimator/change-order route. This endpoint requires OpenAI GPT-4.1 and must not silently fall back to Anthropic."
        });
      }

      const title = body.title || "";
      const description = body.description || "";

      let providerBody = {
        model: body.model || "gpt-4.1",
        max_tokens: body.max_tokens || 2000,
        messages: body.messages || [{ role: "user", content: body.prompt || "" }],
      };

      try {
        if (isIntakeRequest || isEstimateRequest || isChangeOrderGenerateRequest) {
          const items = body.items || "[]";
          const existingExcls = body.excls || "[]";
          const markup = body.markup == null ? 20 : body.markup;
          const laborRate = body.laborRate || 85;
          const location = body.location || "";
          const histCtx = body.histCtx || "";
          const prompt = body.prompt || "";
          const originalEstimateContext = body.originalEstimateContext || "";
          const model = body.model || "gpt-4.1";
          const maxTok = mode === "estimate-generate" ? 8000 : (body.max_tokens || 2000);
          const questionContext = body.questionContext || null;
          const followUpContext = questionContext
            ? " FOLLOW-UP CONTEXT: Original request: " +
              (questionContext.originalPrompt || "") +
              ". Question history: " +
              JSON.stringify(questionContext.history || [])
            : "";
          const isIntakePrompt =
            "IMPORTANT: You are only deciding whether a new estimate request has enough information to proceed." +
            " Return only one JSON object with exactly one of these forms:" +
            ' {"action":"questions","questions":["question 1","question 2"]}' +
            ' or {"action":"ready"}.' +
            " Do not add, edit, remove, or change any line items or exclusions." +
            " Before returning ready, evaluate whether the request contains enough information for every MAJOR ESTIMATING CATEGORY THAT APPLIES TO THIS PROJECT." +
            " Applicable categories may include: project dimensions / quantities, site conditions / demolition / access, foundation / concrete / structural requirements, framing / structural system, roofing / waterproofing, exterior finishes, doors / windows / openings, interior finishes, electrical, plumbing, HVAC / ventilation, specialty equipment / subcontractors, finish level / material grade, and unusual schedule, access, or installation conditions." +
            " Do NOT ask about categories that clearly do not apply to the project." +
            " Do NOT return ready until every applicable major category that could materially affect cost is either answered, already stated in the original request/history, explicitly stated as unknown/not applicable, or reasonably estimable without another field answer." +
            " Before asking questions, mentally evaluate the applicable categories and identify only the unresolved ones." +
            " Ask the minimum number of SPECIFIC questions needed to resolve those unresolved categories." +
            " Prefer grouping related unresolved details into one round rather than asking them piecemeal over many rounds." +
            " Do not ask administrative questions, budget questions, client/property-owner questions, contact information, or other project-profile details unless they directly affect pricing." +
            " Treat the original estimate request and prior questionContext as authoritative known information." +
            " Never ask the user to restate the project type, main scope, or other information already provided." +
            " Do not repeat resolved questions." +
            " Unknown, don't know, not sure, N/A, or unavailable are valid resolved answers." +
            " For substantially identical project information, apply the same completeness standard before deciding whether to return ready." +
            " Do NOT require perfect construction documents. Intake is complete when there is enough information to create a defensible estimate with reasonable assumptions." +
            " Do not explain anything.";
          let systemPrompt;
          if (isCOIntakeRequest) {
            systemPrompt =
              "IMPORTANT: You are only deciding whether a change order has enough information to proceed. Return only one JSON object with exactly one of these forms: {\"action\":\"questions\",\"questions\":[\"question 1\",\"question 2\"]} or {\"action\":\"ready\"}. Do not add, edit, remove, or change any line items or costs. " +
              "Use the original CO description and prior questionContext as authoritative known information. Never ask for information already stated in the original description or previous answers. " +
              "Unknown, don't know, N/A, unavailable, or not applicable are valid resolved answers. Treat them as complete. " +
              "Ask only unresolved questions that materially affect scope or price. Do not ask budget questions. Do not ask for contact details. Do not re-ask quantities already supplied such as lengths, counts, or material quantities present in the original request/history. " +
              "Preserve already-known facts such as 500 LF Romex, 10 round boxes, 8 single-gang boxes, and 1 double-gang box; do not ask those again. " +
              "A labor duration without crew size or total labor hours is unresolved. For example, '2 additional days of work' is NOT sufficient by itself if crew size or total labor hours are unknown. " +
              "If the scope includes a duration but not a crew size or total labor-hours fact, ask a question such as 'How many workers will be working for those 2 additional days?' or 'What is the total labor hours for the additional work?' " +
              "Only ask if something materially affects labor, materials, access, change scope, or crew assumptions. Return valid JSON only.";
          } else if (isIntakeRequest) {
            systemPrompt = isIntakePrompt;
          } else if (AI_BREAKDOWN_EXPERIMENT && (mode === 'estimate-generate' || mode === 'change-order-generate')) {
            if (mode === 'change-order-generate') {
              systemPrompt =
                "IMPORTANT: Your entire response must be a single raw JSON object. No markdown, no code fences, no backticks, no explanation. Start your response with { and end with }. You are a construction change order estimator." +
                " RETURN JSON with this top-level shape: {\"title\":\"...\",\"description\":\"...\",\"geometry\":{...},\"openings\":[{...}],\"noOpeningsEvidence\":string|null,\"lineItems\":[{...}]}." +
                " Keep the same line-item/material structure as the estimate workflow: {\"category\":\"...\",\"desc\":\"...\",\"qty\":number,\"unit\":\"...\",\"materials\":[{\"desc\":\"...\",\"qty\":number,\"unit\":\"...\",\"unitCost\":number,\"primary\":true|false,\"quantityBasis\":\"roof-area\"|\"siding-area\"|\"wall-area\"|\"ai-estimated\",\"basisPerUnit\":number|null}],\"laborHours\":number,\"equipmentOrSubCost\":number,\"metadata\":{\"assumptions\":\"...\"}}." +
                " Geometry and openings are optional but, when used, must include evidence objects consistent with the estimate workflow. Use the same Phase1 material metadata fields. " +
                " Material unitCost and completeness contract: " + buildMaterialPricingContractText() +
                " Do not bake markup into unit costs. The server will apply markup authoritatively. " +
                " Do not return authoritative totals, laborCost, materialCost, baseCost, or markup. The model should only determine quantities, material unit prices, labor hours, assumptions, and CO description fields. " +
                " EXACT RULES: materials must always be an array; laborHours and equipmentOrSubCost must always be numeric; include the complete direct-material package required to complete the stated scope, including obvious supporting and accessory materials; if an opening has one missing dimension, use null for that field; noOpeningsEvidence may be a string or null; geometry and openings may be omitted when not applicable, but when provided they must follow the same evidence pattern as estimate generation. " +
                " Current CO title: " + title + ". Description: " + description + ". Original estimate context: " + originalEstimateContext + "." +
                " Current items: " + items + " Current exclusions: " + existingExcls +
                (location ? " Location: " + location + "." : "") +
                (histCtx ? " HISTORICAL: " + histCtx + "." : "") +
                " Return valid JSON only.";
            } else {
              systemPrompt =
                "IMPORTANT: Your entire response must be a single raw JSON object. No markdown, no code fences, no backticks, no explanation. Start your response with { and end with }. You are a construction estimator." +
                " RETURN JSON with this top-level shape: {\"action\":\"add|update|ready\",\"geometry\":{...},\"openings\":[{...}],\"noOpeningsEvidence\":\"\"|null,\"lineItems\":[{...}],\"deleteIndexes\":[],\"updateItems\":[],\"exclusions\":[],\"message\":\"\"}." +
                " Keep the current line item shape exactly: {\"category\":\"...\",\"desc\":\"...\",\"qty\":number,\"unit\":\"...\",\"materials\":[{...}],\"laborHours\":number,\"equipmentOrSubCost\":number,\"metadata\":{\"assumptions\":\"...\"}}." +
                " In addition, include geometry and openings at the top level so the server can verify Phase1 determinism. " +
                " geometry.footprint.length_ft = {\"value\":number|null,\"evidence\":string|null}; geometry.footprint.width_ft = {\"value\":number|null,\"evidence\":string|null}; geometry.wallHeight_ft = {\"value\":number|null,\"evidence\":string|null}; geometry.roof.type = {\"value\":\"gable\"|string|null,\"evidence\":string|null}; geometry.roof.pitch = {\"value\":number|null,\"evidence\":string|null}; geometry.roof.overhang_in = {\"value\":number|null,\"evidence\":string|null}; " +
                " openings must be an array of objects with width_ft:number|null, height_ft:number|null, evidence:string. An opening may have one missing dimension when unresolved; represent it as null. " +
                " noOpeningsEvidence must be a string or null; server decides openingsStatus. " +
                " For each material object, include desc, qty, unit, unitCost, primary, quantityBasis, basisPerUnit. " +
                " Material unitCost and completeness contract: " + buildMaterialPricingContractText() +
                " quantityBasis must be one of: roof-area, siding-area, wall-area, ai-estimated. " +
                " basisPerUnit must be a number or null. If primary unit is sqft, basisPerUnit must be null. If primary unit is a package unit such as bundle/sheet/carton, basisPerUnit is the sqft covered per unit. " +
                " Include all major direct materials and obvious supporting/ancillary materials required to complete the stated scope; do not omit required fasteners, connectors, accessories, or installation-support materials. Exactly one primary:true material is allowed per applicable line item. Accessories must be primary:false and quantityBasis:\"ai-estimated\" with basisPerUnit:null. " +
                " Do not decide openingsStatus. The server decides that. " +
                " Do NOT return authoritative materialCost, laborCost, baseCost, unitCost, total, or markup. Do NOT return any lump-sum totals. The model should only determine quantities, material unit prices, labor hours, assumptions, geometry evidence, and material Phase1 metadata. ContractorDesk will perform all arithmetic and apply markup exactly once. " +
                " STRICT RULES:" +
                " - materials must always be an array (use [] when no materials apply)." +
                " - laborHours must always be numeric (use 0 when none)." +
                " - equipmentOrSubCost must always be numeric (use 0 when none)." +
                " - geometry, openings, and noOpeningsEvidence are required fields for this experiment." +
                " - all defined properties must be present; do not omit required fields, even when null." +
                " Current items: " + items + " Current exclusions: " + existingExcls +
                (location ? " Location: " + location + "." : "") +
                (histCtx ? " HISTORICAL: " + histCtx + "." : "") +
                " RETURN valid JSON only.";
            }
          } else if (isChangeOrderGenerateRequest) {
            systemPrompt =
              "You are drafting one new construction change order. Price only the CURRENT CHANGE ORDER and its follow-up answers, not the underlying estimate or earlier change orders. " +
              "Return JSON with title, a plain-language description of the added scope (no prices), and lineItems with category, desc, qty, unit and direct unitCost. " +
              "Do not return markup or totals. " + buildFlatPricingContractText() +
              " Company direct labor rate: $" + laborRate + "/hr." +
              (location ? " Location: " + location + "." : "");
          } else {
            systemPrompt =
              "IMPORTANT: Your entire response must be a single raw JSON object." +
              " No markdown, no code fences, no backticks, no explanation." +
              " Start your response with { and end with }." +
              " You are a construction estimator." +
              ' Format: {"action":"add","lineItems":[{"category":"Labor","desc":"description","qty":1,"unit":"hrs","unitCost":85,"total":85,"markup":20}],"deleteIndexes":[],"updateItems":[],"residentialSummary":"","projectScope":"","workIncluded":[],"conditionsAssumptions":[],"exclusions":[],"message":"what was done"}' +
              " IMPORTANT: total = qty * unitCost. markup = percentage for client price. " + buildFlatPricingContractText() +
              " Current items: " +
              items +
              " Current exclusions: " +
              existingExcls +
              " Markup: " +
              markup +
              "%. Labor: $" +
              laborRate +
              "/hr." +
              (location ? " Location: " + location + "." : "") +
              (histCtx ? " HISTORICAL: " + histCtx + "." : "") +
              " Rules: lineItems=ADD, deleteIndexes=DELETE, updateItems=UPDATE." +
              " EXISTING ESTIMATE PRESERVATION RULE: Every existing line item is authoritative and LOCKED unless the contractor's current instruction explicitly requests that specific item be changed or removed. Do NOT regenerate, split, consolidate, reinterpret, rename, recategorize, or rewrite unrelated existing line items. Do NOT change unrelated descriptions, quantities, units, costs, prices, markup, or categories. Additional detail about existing work MUST use updateItems for that existing item index. A genuinely separate new scope item specifically requested by the contractor may use lineItems. Explicit removal must use deleteIndexes. A clarification or answer to a follow-up question is NOT permission to rebuild the estimate. Only modify the minimum item(s) necessary to satisfy the contractor's current instruction." +
              " FOLLOW-UP NEW-WORK CLASSIFICATION RULE: For an existing estimate follow-up, any returned lineItem in lineItems must include isNewWork:true and may only represent genuinely new independent work explicitly requested by the contractor. It must not be a material, prep, repair, protection, sundries, accessory, patch, component, or detail item associated with an existing line item. If the work is part of an existing item, or if it is uncertain whether it belongs to existing work, use updateItems instead of lineItems. updateItems MUST reference an existing Current items index, preserve all unspecified fields, and update only the minimum necessary details. Never mark component materials, prep, protection, sundries, or subparts of existing work as new work." +
              " FOLLOW-UP NARRATIVE UPDATE CONTRACT: For an existing-estimate follow-up, return a top-level object named narrativeUpdate with this exact shape: {\"residentialSummary\":false,\"projectScope\":false,\"workIncluded\":false,\"conditionsAssumptions\":false}. Set each flag to true only when the contractor's current instruction requires that specific narrative section to change. Default every flag to false. Exclusion-only commands must leave all narrativeUpdate flags false. Duplicate or no-op commands must leave all narrativeUpdate flags false. Do not regenerate narrative merely because estimate context is available. Existing narrative is authoritative unless its corresponding flag is true. If a flag is false, omit that narrative field or leave it empty. A line-item update does not automatically authorize rewriting all narrative sections. Change only the minimum narrative section(s) necessary to accurately reflect the contractor's requested scope change." +
              " IMPORTANT: when a follow-up adds detail, corrects quantity/specifications, or enriches work already represented in Current items, use updateItems for the closest matching existing line item instead of creating another line item." +
              " Preserve the existing item's established quantity and pricing unless the contractor's instruction specifically requires changing them." +
              " Only return lineItems for genuinely new work that is not already represented in Current items and is explicitly marked with isNewWork:true." +
              " RESIDENTIAL SUMMARY: 1-2 concise sentences describing the overall project; high-level only; do not simply repeat Project Scope or Work Included." +
              " PROJECT SCOPE: readable overview of the primary project areas and intended finished result; more descriptive than Residential Summary; do not simply copy Work Included." +
              " WORK INCLUDED: complete detailed list of all materially included work; no arbitrary item cap; do not merely repeat the Project Scope paragraph." +
              " CONDITIONS ASSUMPTIONS: allowances, supplier calculations, owner responsibilities, measurements awaiting verification, existing conditions, and other assumptions/conditions affecting the estimate." +
              " During an existing-estimate follow-up, preserve existing Residential Summary, Project Scope, Work Included, and Conditions/Assumptions except for the minimum text necessary to reflect the requested change. Do not regenerate unrelated narrative from scratch." +
              " EXCLUSIONS: only work/materials not included in the contract price; do not put conditions or assumptions into Exclusions; preserve the existing instruction not to repeat exclusions already in the current exclusions list." +
              " IMPORTANT: AI must never infer or invent contractual exclusions merely because work was not mentioned in the contractor's scope. Exclusions may only be returned when the contractor/user explicitly states something is excluded, not included, by owner/customer, outside the scope, or otherwise clearly not part of the contract, or when that exclusion already exists in the current exclusions list. The absence of work from the scope is not evidence that it is contractually excluded. Examples: 'Existing appliances stay' does not imply appliance replacement or relocation is excluded; 'Keep existing plumbing locations' does not imply plumbing or electrical relocation is excluded. If flooring, permits, structural work, electrical work, or similar items are merely unmentioned, do not create exclusions for them." +
              " When adding exclusions, return them as plain strings in the exclusions array." +
              " Do not repeat exclusions already in the current exclusions list.";
            let flatCurrentItems;
            if(mode==='estimate-generate')systemPrompt+=takeoffPrompt(dimensionCatalog(prompt+followUpContext));
            try{flatCurrentItems=typeof items==='string'?JSON.parse(items):items;}catch(_){}
            if(Array.isArray(flatCurrentItems)&&flatCurrentItems.length===0){
              systemPrompt += " INITIAL ESTIMATE RULE: Current items is empty. The answers in follow-up context describe the initial requested scope, not revisions to existing priced work. Generate the entire specified scope in lineItems, including all component materials and labor, with isNewWork:true on every row. Do not use updateItems because there are no existing item indexes. Populate all requested narrative sections; existing-estimate preservation rules apply only when Current items contains priced rows.";
            }
          }
          if(mode==='estimate-exclusions'){
            systemPrompt='Return only JSON with action:"exclusions", exclusions (array of strings), and message. Draft proposed exclusions for contractor review for the explicitly requested project. Do not change pricing, line items, scope, or assumptions. Do not duplicate current exclusions. Clearly describe suggestions as proposed exclusions requiring contractor review. Current priced items: '+items+'. Existing exclusions: '+existingExcls;
          }
          providerBody = {
            model: model,
            max_tokens: maxTok,
            system: systemPrompt,
            messages: [{ role: "user", content: isChangeOrderGenerateRequest
              ? "CURRENT CHANGE ORDER: " + ([title, description].filter(Boolean).join(" — ") || prompt) +
                followUpContext + (!AI_BREAKDOWN_EXPERIMENT && originalEstimateContext
                  ? "\nOriginal estimate pricing reference only (not scope to add): " + originalEstimateContext : "")
              : prompt + followUpContext }],
          };
        }
        console.log("STEP 4 - AI payload built", { mode, hasSystem: !!providerBody.system });
      } catch (err) {
        console.error("STEP 4 ERROR - Anthropic payload build failed", err);
        if (err && err.stack) {
          console.error(err.stack);
        }
        throw err;
      }

      try {
        console.log("STEP 5 - Sending request to model backend");

        let response;
        let responseText;
        let data;

        // Estimator and change-order routes must use OpenAI GPT-4.1 explicitly and must not silently fall back to Anthropic.
        {
          const openaiModel = "gpt-4.1";
          const openaiMaxTokens = mode === "estimate-generate" ? 8000 : ((providerBody && providerBody.max_tokens) || 2000);
          const openaiBody = {
            model: openaiModel,
            messages: [
              { role: "system", content: (providerBody && providerBody.system) || "" },
              { role: "user", content: (providerBody && providerBody.messages && providerBody.messages[0] && providerBody.messages[0].content) || "" }
            ],
            max_tokens: openaiMaxTokens,
            temperature: 0
          };
          if(mode==='estimate-exclusions')openaiBody.response_format=buildEstimateExclusionsSchema();
          if(isChangeOrderGenerateRequest && !AI_BREAKDOWN_EXPERIMENT){
            openaiBody.max_tokens = 4000;
            openaiBody.response_format = buildFlatCOGenerateSchema();
          }
          if (mode === "estimate-generate") {
            openaiBody.max_tokens = 8000;
            openaiBody.response_format = buildFlatEstimateGenerateSchema();
          }
          if (AI_BREAKDOWN_EXPERIMENT && (mode === "estimate-generate" || mode === "change-order-generate")) {
            openaiBody.max_tokens = 8000;
            const isCO = mode === "change-order-generate";
            const schemaRequired = isCO
              ? [
                  "title",
                  "description",
                  "geometry",
                  "openings",
                  "noOpeningsEvidence",
                  "message",
                  "lineItems"
                ]
              : [
                  "action",
                  "lineItems",
                  "deleteIndexes",
                  "updateItems",
                  "exclusions",
                  "message"
                ];
            const schemaProperties = isCO
              ? {
                  title: { type: "string" },
                  description: { type: "string" },
                  geometry: {
                    type: ["object", "null"],
                    additionalProperties: false,
                    required: ["footprint", "wallHeight_ft", "roof"],
                    properties: {
                      footprint: {
                        type: ["object", "null"],
                        additionalProperties: false,
                        required: ["length_ft", "width_ft"],
                        properties: {
                          length_ft: {
                            type: ["object", "null"],
                            additionalProperties: false,
                            required: ["value", "evidence"],
                            properties: {
                              value: { type: ["number", "null"] },
                              evidence: { type: ["string", "null"] }
                            }
                          },
                          width_ft: {
                            type: ["object", "null"],
                            additionalProperties: false,
                            required: ["value", "evidence"],
                            properties: {
                              value: { type: ["number", "null"] },
                              evidence: { type: ["string", "null"] }
                            }
                          }
                        }
                      },
                      wallHeight_ft: {
                        type: ["object", "null"],
                        additionalProperties: false,
                        required: ["value", "evidence"],
                        properties: {
                          value: { type: ["number", "null"] },
                          evidence: { type: ["string", "null"] }
                        }
                      },
                      roof: {
                        type: ["object", "null"],
                        additionalProperties: false,
                        required: ["type", "pitch", "overhang_in"],
                        properties: {
                          type: {
                            type: ["object", "null"],
                            additionalProperties: false,
                            required: ["value", "evidence"],
                            properties: {
                              value: { type: ["string", "null"] },
                              evidence: { type: ["string", "null"] }
                            }
                          },
                          pitch: {
                            type: ["object", "null"],
                            additionalProperties: false,
                            required: ["value", "evidence"],
                            properties: {
                              value: { type: ["number", "null"] },
                              evidence: { type: ["string", "null"] }
                            }
                          },
                          overhang_in: {
                            type: ["object", "null"],
                            additionalProperties: false,
                            required: ["value", "evidence"],
                            properties: {
                              value: { type: ["number", "null"] },
                              evidence: { type: ["string", "null"] }
                            }
                          }
                        }
                      }
                    }
                  },
                  openings: {
                    type: ["array", "null"],
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: ["width_ft", "height_ft", "evidence"],
                      properties: {
                        width_ft: { type: ["number", "null"] },
                        height_ft: { type: ["number", "null"] },
                        evidence: { type: "string" }
                      }
                    }
                  },
                  noOpeningsEvidence: { type: ["string", "null"] },
                  message: { type: ["string", "null"] },
                  lineItems: {
                    type: "array",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: [
                        "category",
                        "desc",
                        "qty",
                        "unit",
                        "materials",
                        "laborHours",
                        "equipmentOrSubCost",
                        "metadata"
                      ],
                      properties: {
                        category: { type: "string" },
                        desc: { type: "string" },
                        qty: { type: "number" },
                        unit: { type: "string" },
                        materials: {
                          type: "array",
                          items: {
                            type: "object",
                            additionalProperties: false,
                            required: [
                              "desc",
                              "qty",
                              "unit",
                              "unitCost",
                              "primary",
                              "quantityBasis",
                              "basisPerUnit"
                            ],
                            properties: {
                              desc: { type: "string" },
                              qty: { type: "number" },
                              unit: { type: "string" },
                              unitCost: {
                                type: "number",
                                description: "Direct material acquisition cost per unit only. Excludes labor, installation, equipment, subcontractor cost, overhead, profit, markup, tax, and delivery unless separately represented."
                              },
                              primary: { type: "boolean" },
                              quantityBasis: {
                                type: "string",
                                enum: ["roof-area", "siding-area", "wall-area", "ai-estimated"]
                              },
                              basisPerUnit: { type: ["number", "null"] }
                            }
                          }
                        },
                        laborHours: { type: "number" },
                        equipmentOrSubCost: { type: "number" },
                        metadata: {
                          type: "object",
                          additionalProperties: false,
                          required: ["assumptions"],
                          properties: {
                            assumptions: { type: "string" }
                          }
                        }
                      }
                    }
                  }
                }
              : {
                  action: { type: "string" },
                  lineItems: {
                    type: "array",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: [
                        "category",
                        "desc",
                        "qty",
                        "unit",
                        "materials",
                        "laborHours",
                        "equipmentOrSubCost",
                        "metadata"
                      ],
                      properties: {
                        category: { type: "string" },
                        desc: { type: "string" },
                        qty: { type: "number" },
                        unit: { type: "string" },
                        materials: {
                          type: "array",
                          items: {
                            type: "object",
                            additionalProperties: false,
                            required: [
                              "desc",
                              "qty",
                              "unit",
                              "unitCost",
                              "primary",
                              "quantityBasis",
                              "basisPerUnit"
                            ],
                            properties: {
                              desc: { type: "string" },
                              qty: { type: "number" },
                              unit: { type: "string" },
                              unitCost: {
                                type: "number",
                                description: "Direct material acquisition cost per unit only. Excludes labor, installation, equipment, subcontractor cost, overhead, profit, markup, tax, and delivery unless separately represented."
                              },
                              primary: { type: "boolean" },
                              quantityBasis: {
                                type: "string",
                                enum: ["roof-area", "siding-area", "wall-area", "ai-estimated"]
                              },
                              basisPerUnit: { type: ["number", "null"] }
                            }
                          }
                        },
                        laborHours: { type: "number" },
                        equipmentOrSubCost: { type: "number" },
                        metadata: {
                          type: "object",
                          additionalProperties: false,
                          required: ["assumptions"],
                          properties: {
                            assumptions: { type: "string" }
                          }
                        }
                      }
                    }
                  },
                  deleteIndexes: {
                    type: "array",
                    items: { type: "number" }
                  },
                  updateItems: {
                    type: "array",
                    maxItems: 0,
                    items: {
                      type: "object",
                      additionalProperties: false,
                      properties: {},
                      required: []
                    }
                  },
                  exclusions: {
                    type: "array",
                    items: { type: "string" }
                  },
                  message: {
                    type: "string"
                  }
                };
            openaiBody.response_format = {
              type: "json_schema",
              json_schema: {
                name: isCO ? "change_order_generate_schema" : "estimate_generate_schema",
                strict: true,
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: schemaRequired,
                  properties: schemaProperties
                }
              }
            };
          }
          response = await fetch("https://api.openai.com/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": "Bearer " + openaiKey
            },
            body: JSON.stringify(openaiBody),
          });
          if (mode === "change-order-generate") {
            console.log("CO_OPENAI_DIAGNOSTIC status", response && response.status, "ok", response && response.ok);
          }
          console.log("STEP 6 - OpenAI response received", { status: response.status, ok: response.ok });
          responseText = await response.text();
          if (!response.ok) {
            console.error('[AI provider] OpenAI request failed', { status: response.status, mode });
            const error = response.status === 401 ? 'ai_authentication_failed' : 'ai_provider_failed';
            const message = response.status === 401
              ? 'The estimator OpenAI API key was rejected. An administrator must verify the existing key in Railway. No estimate changes were applied.'
              : 'The estimator AI provider returned HTTP ' + response.status + '. No estimate changes were applied.';
            return res.status(response.status === 401 ? 503 : 502).json({ error, message, provider: 'openai', providerStatus: response.status });
          }
          try {
            const openaiJson = responseText ? JSON.parse(responseText) : {};
            if (mode === "change-order-generate") {
              const choice = openaiJson && openaiJson.choices && openaiJson.choices[0];
              const message = choice && choice.message ? choice.message : null;
              const refusal = message && message.refusal ? message.refusal : null;
              const content = message && message.content ? message.content : null;
              console.log("CO_OPENAI_DIAGNOSTIC finish_reason", choice && choice.finish_reason);
              console.log("CO_OPENAI_DIAGNOSTIC has_content", !!content);
              console.log("CO_OPENAI_DIAGNOSTIC content", content);
              console.log("CO_OPENAI_DIAGNOSTIC refusal", refusal);
              if (!response.ok) {
                console.log("CO_OPENAI_DIAGNOSTIC raw_error_response", responseText);
              }
            }
            const messageText = (openaiJson.choices && openaiJson.choices[0] && openaiJson.choices[0].message && openaiJson.choices[0].message.content) || "";
            data = { content: [{ text: messageText }], _raw: openaiJson };
            if (mode === 'estimate-generate') {
              let parsedEstimate = null;
              try {
                parsedEstimate = (messageText && messageText.trim()) ? JSON.parse(messageText.trim()) : null;
              } catch (parseErr) {
                parsedEstimate = null;
              }
              let currentEstimateItems = [];
              try { currentEstimateItems = typeof body.items === 'string' ? JSON.parse(body.items) : body.items; } catch (_) {}
              if(parsedEstimate && !AI_BREAKDOWN_EXPERIMENT){
                try{
                  const questionContext=body.questionContext;
                  const source=(body.prompt||'')+(questionContext?' FOLLOW-UP CONTEXT: Original request: '+(questionContext.originalPrompt||'')+'. Question history: '+JSON.stringify(questionContext.history||[]):'');
                  applyAreaTakeoffs(parsedEstimate,dimensionCatalog(source));
                  normalizeFlatGeneratedItems(parsedEstimate,body.laborRate||85);
                }
                catch(err){return res.status(502).json({error:'generation_failed',message:err.message});}
                if(Array.isArray(currentEstimateItems)&&currentEstimateItems.length===0){
                  for(const item of parsedEstimate.lineItems||[])item.isNewWork=true;
                }
                data.content[0].text=JSON.stringify(parsedEstimate);
              }
              const validExistingUpdate = Array.isArray(currentEstimateItems) && Array.isArray(parsedEstimate?.updateItems) && parsedEstimate.updateItems.some(item =>
                Number.isInteger(item.index) && item.index >= 0 && item.index < currentEstimateItems.length &&
                ['qty', 'unitCost', 'total', 'markup'].every(key => typeof item[key] === 'number' && Number.isFinite(item[key])) &&
                typeof item.desc === 'string' && item.desc.trim().length > 0);
              const validGeneratedItem=Array.isArray(parsedEstimate?.lineItems)&&parsedEstimate.lineItems.some(item=>item&&item.isNewWork!==false);
              if (parsedEstimate && !validGeneratedItem && !validExistingUpdate) {
                console.error('[AI ESTIMATE SERVER] estimate-generate returned zero lineItems in a valid structured response', {
                  mode,
                  parsedEstimateKeys: parsedEstimate && typeof parsedEstimate === 'object' ? Object.keys(parsedEstimate) : [],
                  finishReason: openaiJson && openaiJson.choices && openaiJson.choices[0] && openaiJson.choices[0].finish_reason
                });
                return res.status(502).json({
                  error: 'generation_failed',
                  message: 'AI estimate generation returned no lineItems for a full estimate request.'
                });
              }
            }
          } catch (parseErr) {
            if (mode === "change-order-generate") {
              console.log("CO_OPENAI_DIAGNOSTIC parse_error", parseErr && parseErr.message ? parseErr.message : parseErr);
              console.log("CO_OPENAI_DIAGNOSTIC raw_response_text", responseText);
            }
            data = { rawText: responseText };
          }
          if (mode === "change-order-generate") {
            console.log("CO_OPENAI_DIAGNOSTIC parsed_data_keys", data && Object.keys(data));
            console.log("CO_OPENAI_DIAGNOSTIC parsed_content_text_exists", !!(data && data.content && data.content[0] && data.content[0].text));
          }
          console.log("STEP 7 - OpenAI response parsed", { status: response.status, mode, hasContent: !!(data && data.content) });
          if (!response.ok) {
            console.error("[/api/estimate] OpenAI non-OK response", { status: response.status, body: responseText, mode: mode });
          }
        }
        const generationFailure = detectGenerationFailure(data, mode);
        if (generationFailure.failed) {
          console.error("[AI ESTIMATE SERVER] generation failed due to truncation", {
            mode,
            stopReason: data && data.stop_reason,
            provider: 'openai'
          });
          return res.status(502).json({
            error: generationFailure.error,
            message: generationFailure.message
          });
        }
        if(mode==='estimate-exclusions'){
          try{
            const parsed=JSON.parse(data.content[0].text);
            if(parsed.action!=='exclusions'||!Array.isArray(parsed.exclusions)||parsed.exclusions.some(x=>typeof x!=='string'))throw new Error('Invalid exclusions shape');
            return res.status(response.status).json({action:'exclusions',exclusions:parsed.exclusions,message:parsed.message||'Review proposed exclusions before sending.'});
          }catch(err){return res.status(502).json({error:'Invalid exclusions response. No estimate changes were applied.'});}
        }
        if (isIntakeRequest && data && data.content && data.content[0] && typeof data.content[0].text === "string") {
          try {
            const rawText = data.content[0].text;
            const parsedText = JSON.parse(rawText.trim());
            const followUpRound = Boolean(body && body.questionContext && Array.isArray(body.questionContext.history) && body.questionContext.history.length);
            const readinessResult = isCOIntakeRequest ? validateCOIntakeReadiness({
              title: title || body.title || '',
              description: description || body.description || '',
              prompt: body.prompt || '',
              questionContext: body.questionContext || null
            }) : null;
            const finalObject = (() => {
              if (parsedText && (parsedText.action === "questions" || parsedText.action === "ready")) {
                let finalText = isEstimateIntakeRequest ? removeAnsweredIntakeQuestions(parsedText,body.questionContext) : parsedText;
                if (isCOIntakeRequest && finalText.action === "ready" && readinessResult) {
                  finalText = readinessResult;
                }
                return finalText;
              }
              return null;
            })();

            console.log("CO_INTAKE_DIAGNOSTIC " + JSON.stringify({
              isCOIntakeRequest,
              round: followUpRound ? "follow-up" : "first",
              prompt: body && body.prompt,
              questionContext: body && body.questionContext,
              rawProviderText: rawText,
              extractedModelContent: data && data.content && data.content[0] && data.content[0].text,
              parsedIntakeObject: parsedText,
              validateCOIntakeReadiness: readinessResult,
              finalObject,
              status: response && response.status,
              httpStatus: response && response.status
            }, null, 0));

            if (finalObject) {
              console.log("STEP 8 - Returning response to client");
              return res.status(response.status).json(finalObject);
            }
          } catch (err) {
            console.log("CO_INTAKE_DIAGNOSTIC " + JSON.stringify({
              isCOIntakeRequest,
              round: Boolean(body && body.questionContext && Array.isArray(body.questionContext.history) && body.questionContext.history.length) ? "follow-up" : "first",
              prompt: body && body.prompt,
              questionContext: body && body.questionContext,
              rawProviderText: (data && data.content && data.content[0] && data.content[0].text) || null,
              extractedModelContent: (data && data.content && data.content[0] && data.content[0].text) || null,
              parsedIntakeObject: null,
              validateCOIntakeReadiness: null,
              finalObject: null,
              status: response && response.status,
              httpStatus: response && response.status,
              parseError: err && err.message ? err.message : err
            }, null, 0));
            // Fall back to the standard provider response if the model does not follow the intake format.
          }
        }
        if (isChangeOrderGenerateRequest && !AI_BREAKDOWN_EXPERIMENT) {
          try {
            return res.json(buildFlatCOResponse(JSON.parse(data.content[0].text), body));
          } catch (err) {
            return res.status(502).json({error:'change_order_generation_failed', message:'Could not price this change order: ' + err.message});
          }
        }
        // If experiment flag is enabled and this is an estimate or CO generation run, normalize the AI breakdown server-side
        if (AI_BREAKDOWN_EXPERIMENT && (mode === 'estimate-generate' || mode === 'change-order-generate')){
          try{
            const rawText = (data && data.content && data.content[0] && data.content[0].text) || (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || (data && data.rawText) || '';
            if (mode === "change-order-generate") {
              console.log("CO_OPENAI_DIAGNOSTIC rawText_before_parse", rawText);
            }
            console.log("AI BREAKDOWN RAW RESPONSE:", rawText);
            let parsed = null;
            try{ parsed = rawText ? JSON.parse(rawText.trim()) : null; }catch(pErr){
              if (mode === "change-order-generate") {
                console.log("CO_OPENAI_DIAGNOSTIC parse_failed", pErr && pErr.message ? pErr.message : pErr);
              }
              console.error("AI BREAKDOWN JSON PARSE FAILED:", rawText);
              parsed = null;
            }
            if (mode === "change-order-generate") {
              const parsedKeys = parsed && typeof parsed === 'object' ? Object.keys(parsed) : [];
              console.log("CO_OPENAI_DIAGNOSTIC parsed_keys", parsedKeys);
              console.log("CO_OPENAI_DIAGNOSTIC lineItems_is_array", !!(parsed && Array.isArray(parsed.lineItems)));
              console.log("CO_OPENAI_DIAGNOSTIC lineItems_length", parsed && Array.isArray(parsed.lineItems) ? parsed.lineItems.length : null);
            }
            if(!parsed || !Array.isArray(parsed.lineItems) || !parsed.lineItems.length){
              return res.status(200).json({action:'error',message:'AI must return JSON with a lineItems array containing materials and labor breakdown for each generated item.',rawText: rawText});
            }
            const inputTextForLabor = (body.title || '') + ' ' + (body.description || '') + ' ' + (body.prompt || '') + ' ' + (body.originalEstimateContext || '');
            const questionHistoryForLabor = body.questionContext && Array.isArray(body.questionContext.history) ? body.questionContext.history : [];
            const authoritativeLabor = buildAuthoritativeLaborFact(inputTextForLabor, questionHistoryForLabor);
            if (mode === "change-order-generate") {
              const aiParsedBeforeNormalize = JSON.parse(JSON.stringify(parsed));
              console.log('CO_PRICING_DIAGNOSTIC ' + JSON.stringify({
                parsedAIOutputBeforeNormalize: aiParsedBeforeNormalize,
                authoritativeLabor: authoritativeLabor,
                note: 'Raw parsed model output before normalizeAIGenerated()'
              }, null, 0));
            }
            try {
              if (parsed.geometry) {
                const verified = verifyAndComputeCanonical(parsed, body.questionContext || {});
                applyPrimaryMaterialOverrides(parsed, verified);
              }
            } catch (phase1Err) {
              console.warn("AI BREAKDOWN PHASE1 GEOMETRY WARNING:", phase1Err && phase1Err.message ? phase1Err.message : phase1Err);
            }
            applyAuthoritativeMaterialPricing(parsed);
            if (mode === 'estimate-generate' || mode === 'change-order-generate') {
              applyAuthoritativeLaborInvariant(parsed, authoritativeLabor);
              parsed.lineItems.forEach(function(li){
                alignLineItemQuantityToPrimaryMaterial(li);
              });
            }
            let normalized;
            try{
              normalized = normalizeAIGenerated(parsed, Number(body.laborRate ?? 85), Number(body.markup ?? 20));
            }catch(err){
              console.error("AI BREAKDOWN NORMALIZATION ERROR:", err.message || err);
              console.error("AI BREAKDOWN RAW RESPONSE:", rawText);
              throw err;
            }
            if(!normalized){
              return res.status(500).json({error:'Normalization failed.'});
            }
            const normalizedBudgetImpact = normalized.reduce(function(sum, li){
              return sum + (Number(li.total) || 0);
            }, 0);
            const markupPct = Number(body.markup ?? 20);
            const totalMaterialsCost = normalized.reduce(function(sum, li){
              return sum + (Number(li.aiBreakdown && li.aiBreakdown.materials ? li.aiBreakdown.materials.reduce(function(mSum, m){ return mSum + (Number(m.qty || 0) * Number(m.unitCost || 0)); }, 0) : 0) || 0);
            }, 0);
            const totalLaborHours = normalized.reduce(function(sum, li){
              return sum + (Number(li.aiBreakdown && li.aiBreakdown.laborHours) || 0);
            }, 0);
            const totalLaborCost = normalized.reduce(function(sum, li){
              return sum + (Number(li.total) || 0) - (Number(li.aiBreakdown && li.aiBreakdown.materials ? li.aiBreakdown.materials.reduce(function(mSum, m){ return mSum + (Number(m.qty || 0) * Number(m.unitCost || 0)); }, 0) : 0) || 0) - (Number(li.aiBreakdown && li.aiBreakdown.equipmentOrSubCost) || 0);
            }, 0);
            const totalEquipmentOrSubCost = normalized.reduce(function(sum, li){
              return sum + (Number(li.aiBreakdown && li.aiBreakdown.equipmentOrSubCost) || 0);
            }, 0);
            const subtotal = normalizedBudgetImpact;
            const markupAmount = Number((subtotal * (markupPct / 100)).toFixed(2));
            const finalTotal = Number((subtotal + markupAmount).toFixed(2));
            if (mode === "change-order-generate") {
              console.log('CO_PRICING_DIAGNOSTIC ' + JSON.stringify({
                lineItems: normalized.map(function(li){
                  const materialCost = Number(li.aiBreakdown && li.aiBreakdown.materials ? li.aiBreakdown.materials.reduce(function(s, m){ return s + (Number(m.qty || 0) * Number(m.unitCost || 0)); }, 0) : 0) || 0;
                  const laborHours = Number(li.aiBreakdown && li.aiBreakdown.laborHours) || 0;
                  const laborRate = Number(body.laborRate ?? 85);
                  const laborCost = Number((laborHours * laborRate).toFixed(2));
                  const equipmentOrSubCost = Number(li.aiBreakdown && li.aiBreakdown.equipmentOrSubCost) || 0;
                  const baseCost = Number((materialCost + laborCost + equipmentOrSubCost).toFixed(2));
                  const lineItemMarkupPct = Number(markupPct);
                  const lineItemMarkupAmount = Number((baseCost * (lineItemMarkupPct / 100)).toFixed(2));
                  return {
                    desc: li.desc,
                    materialCost: Number(materialCost.toFixed(2)),
                    laborHours: laborHours,
                    laborRate: laborRate,
                    laborCost: laborCost,
                    equipmentOrSubCost: Number(equipmentOrSubCost.toFixed(2)),
                    baseCost: Number(baseCost.toFixed(2)),
                    markupPct: lineItemMarkupPct,
                    markupAmount: Number(lineItemMarkupAmount.toFixed(2)),
                    finalLineItemTotal: Number((Number(li.total) || baseCost).toFixed(2))
                  };
                }),
                topLevelPricing: {
                  totalMaterialsCost: Number(totalMaterialsCost.toFixed(2)),
                  totalLaborHours: Number(totalLaborHours.toFixed(2)),
                  totalLaborCost: Number(totalLaborCost.toFixed(2)),
                  totalEquipmentOrSubCost: Number(totalEquipmentOrSubCost.toFixed(2)),
                  subtotal: Number(subtotal.toFixed(2)),
                  markupPct: markupPct,
                  markupAmount: Number(markupAmount.toFixed(2)),
                  budgetImpact: Number(normalizedBudgetImpact.toFixed(2)),
                  finalTotal: Number(finalTotal.toFixed(2))
                },
                note: 'Actual normalized line items and server totals after normalizeAIGenerated()'
              }, null, 0));
            }
            const out = mode === 'change-order-generate'
              ? {
                  title: parsed.title || title || '',
                  description: parsed.description || description || '',
                  lineItems: normalized,
                  baseCost: Number(normalizedBudgetImpact.toFixed(2)),
                  markupPct: markupPct,
                  markupAmount: Number(markupAmount.toFixed(2)),
                  budgetImpact: Number(finalTotal.toFixed(2)),
                  clientTotal: Number(finalTotal.toFixed(2)),
                  finalTotal: Number(finalTotal.toFixed(2)),
                  message: parsed.message || ''
                }
              : {
                  action: parsed.action || 'add',
                  lineItems: normalized,
                  deleteIndexes: parsed.deleteIndexes || [],
                  updateItems: parsed.updateItems || [],
                  exclusions: parsed.exclusions || [],
                  message: parsed.message || ''
                };
            console.log('STEP 8 - Returning normalized estimate to client');
            return res.status(response.status).json(out);
          }catch(err){
            console.error('STEP 8 ERROR - Normalization failed',err);
            if(err && err.stack) console.error(err.stack);
            return res.status(500).json({error:'Server normalization failure.'});
          }
        }
        console.log("STEP 8 - Returning response to client");
        return res.status(response.status).json(data);
      } catch (err) {
        console.error("STEP 5/6/7 ERROR - OpenAI request/response failed", err);
        if (err && err.stack) {
          console.error(err.stack);
        }
        throw err;
      }
    } catch (err) {
      console.error("STEP 3/4/5 ERROR - Processing failed", err);
      if (err && err.stack) {
        console.error(err.stack);
      }
      throw err;
    }
  } catch (err) {
    console.log("[AI ESTIMATE SERVER] error", {
      elapsedMs: Date.now() - routeStart,
      errName: err && err.name,
      errMessage: err && err.message,
      ts: new Date().toISOString()
    });
    console.error("[/api/estimate] route error", err);
    if (err && err.stack) {
      console.error(err.stack);
    }
    return res.status(500).json({ error: "Failed to reach AI provider." });
  }
}

// Paid AI endpoints require a valid account and an active company membership.
const {requireAppUser,trustedOrigin}=require('./lib/authApi');
const {requireCompany}=require('./lib/companySupportApi');
app.post('/api/estimate',requireAppUser,requireCompany,trustedOrigin,estimateHandler);
app.post('/api/daily-log',requireAppUser,requireCompany,trustedOrigin,dailyLogHandler);

// Register data APIs before the SPA fallback so API responses remain JSON.
installPostgresRoutes(app);
require('./lib/authApi').installAuthRoutes(app);
installDataRoutes(app);

app.use((req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

if (require.main === module) {
require('./lib/signupAlerts').startSignupAlertWorker();
app.listen(PORT, "0.0.0.0", () => {
    console.log("Server running on port", PORT);
  });
}

module.exports = {
  app,
  estimateHandler,
  dailyLogHandler,
  removeAnsweredIntakeQuestions,
  buildEstimateExclusionsSchema,
  validateCOIntakeReadiness,
  hasLaborDurationStatement,
  hasResolvedCrewOrLaborHoursFact,
  parseCrewSizeFromText,
  parseDurationFromText,
  parseTotalLaborHoursFromText,
  buildAuthoritativeLaborFact,
  applyAuthoritativeLaborInvariant,
  applyCOAuthoritativeLabor,
  alignLineItemQuantityToPrimaryMaterial,
  buildMaterialCompletenessContractText,
  buildMaterialPricingContractText,
  buildFlatPricingContractText,
  normalizeFlatGeneratedItems,
  MATERIAL_PRICE_CATALOG,
  normalizeMaterialDescription,
  normalizeMaterialUnit,
  resolveCanonicalMaterialIdentity,
  resolveCatalogMaterialKey,
  applyAuthoritativeMaterialPricing,
  applyAuthoritativeQuantityProtection,
  buildNormalizedWorkAreaIdentity,
  generateBaselineExclusionsForScope,
  normalizeBrianTillerFixture,
  makeBrianTillerRegressionFixture,
  normalizeAIGenerated,
  RESIDENTIAL_REPAIR_PRODUCTION_STANDARDS,
  RESIDENTIAL_REPAIR_MINIMUM_PROJECT_LABOR_HOURS,
  getResidentialRepairProductionStandard,
  calculateResidentialRepairLabor,
  calculateResidentialRepairProjectMinimum,
  calculateResidentialRepairPricing,
  applyResidentialRepairQuantityProvenance,
  buildResidentialRepairProjectSummary,
  getCompanyLaborRate,
  detectGenerationFailure,
};
