import type { CategorySource } from '@radar/contracts';

export const UNCATEGORIZED = '未分类';
export const SITE_WIDE_TREND = '全站趋势';

export const STANDARD_CATEGORIES = [
  '家居厨卫',
  '3C数码',
  '庭院园艺',
  '灯具照明',
  '汽摩配件',
  '五金工具',
  '美妆个护',
  '宠物用品',
  '运动户外',
  '服饰鞋包',
  '母婴玩具',
  '玩具配饰',
  '收纳清洁',
  '食品日用',
  SITE_WIDE_TREND,
  UNCATEGORIZED,
] as const;

export type StandardCategory = (typeof STANDARD_CATEGORIES)[number];
export type { CategorySource };

export interface ResolveCategoryInput {
  manual?: string | null;
  aiCategoryStd?: string | null;
  trackCategoryGroup?: string | null;
  trackName?: string | null;
  categoryPath?: string | null;
  title?: string | null;
}

export interface ResolvedCategory {
  category: string;
  categorySource: CategorySource;
  categoryAuto: string;
}

const STANDARD_SET = new Set<string>(STANDARD_CATEGORIES);

const PRESET_GROUP_MAP: Record<string, string> = {
  全站趋势: SITE_WIDE_TREND,
  家居厨卫: '家居厨卫',
  '家居细分·跨境': '家居厨卫',
  '家具小件·跨境': '家居厨卫',
  '家居灯饰·跨境': '灯具照明',
  灯具照明: '灯具照明',
  庭院园艺: '庭院园艺',
  '花园细分·跨境': '庭院园艺',
  '3C数码': '3C数码',
  汽摩配件: '汽摩配件',
  五金工具: '五金工具',
  美妆个护: '美妆个护',
  宠物用品: '宠物用品',
  运动户外: '运动户外',
  服饰鞋包: '服饰鞋包',
  母婴玩具: '母婴玩具',
  玩具配饰: '玩具配饰',
  收纳清洁: '收纳清洁',
  食品日用: '食品日用',
  // Common AI / synonym normalizations
  家居厨房: '家居厨卫',
  厨房餐饮: '家居厨卫',
  家居家纺: '家居厨卫',
  消费电子: '3C数码',
  数码电子: '3C数码',
  电子配件: '3C数码',
  汽车用品: '汽摩配件',
  汽车配件: '汽摩配件',
  健康个护: '美妆个护',
  美妆护肤: '美妆个护',
  户外庭院: '庭院园艺',
  户外运动: '运动户外',
  家居收纳: '收纳清洁',
  家居清洁: '收纳清洁',
  清洁收纳: '收纳清洁',
  美妆母婴: '美妆个护',
  玩具益智: '玩具配饰',
  灯饰照明: '灯具照明',
  照明灯具: '灯具照明',
  食品生鲜: '食品日用',
  食品百货: '食品日用',
  日用百货: '食品日用',
};

type WeightedPattern = readonly [RegExp, number];

/**
 * Weighted EN / ZH / ES / PT phrase rules covering Amazon, Temu, Walmart, eBay, and Mercado Libre.
 * Matches in the first 80 chars of a product title get a 2x boost to overcome SEO tail spam.
 */
const CATEGORY_RULES: ReadonlyArray<readonly [StandardCategory, readonly WeightedPattern[]]> = [
  [
    '宠物用品',
    [
      [
        /\b(pet supplies|dog toy|cat tree|cat litter|pet bed|dog leash|pet feeder|pet grooming|dog collar|cat scratcher|aquarium|puppy|puppies|kitten|kittens|pet carrier|dog harness|pet bowl|dog bed|cat bed|chew toy|pet hair remover|bark collar|poop bag|litter box|pet toilet|water and food bowl|hairball|joint care treats)\b/gi,
        7,
      ],
      [/(宠物|猫粮|狗粮|猫砂|牵引绳|猫抓板|宠物窝|猫爬架|宠物用品|狗狗|猫咪)/gi, 7],
      [
        /\b(mascotas?|mascotimundo|perros?|gatos?|felino|cachorro|nupec|vetoquinol|azodyl|alimento h[uú]medo|razas? mini|razas? peque[nñ]as|croquetas|correa para perro|cama para perro|arenero|rascador|collar para perro|premios.*treats?)\b/gi,
        7,
      ],
    ],
  ],
  [
    '汽摩配件',
    [
      [
        /\b(car jump starter|jump starter|car battery|tire step|roof rack|vehicle emergency|automotive|truck suv|car accessories|car &? ?truck accessories|truck accessories|auto parts|car parts|car cover|pickup truck|dash cam|obd2|car charger|car mount|car phone holder|seat cover|windshield|car vacuum|car organizer|trunk organizer|motorcycle|headlight bulb|wiper blade|tire inflator|floor mats? for car|hood deflector|bug shield|wheel chocks?|car door|sun visor|license plate|bumper|fender|body emblem|retainer clip|sill scuff|car antenna|rv trailer|camper|car truck)\b/gi,
        6,
      ],
      [/(汽车|车载|汽摩|行车记录|胎压|轮胎|应急启动|车用|摩托车|后备箱|洗车|遮阳挡)/gi, 6],
      [
        /\b(accesorios para veh[ií]culos|automotriz|para auto|para carro|motocicleta|est[eé]reo para auto|funda para auto|limpiaparabrisas|c[aá]mara de reversa)\b/gi,
        6,
      ],
    ],
  ],
  [
    '五金工具',
    [
      [
        /\b(tools?\s*&\s*home improvement|home improvement|power tools?|tool kit|toolbox|dewalt|makita|milwaukee|cordless drill|wrench|screwdriver|impact driver|saw blade|electric saw|soldering|multimeter|pliers|hammer|socket set|hardware tools?|angle grinder|laser level|rotary tool|ratchet|drill bit|tool organizer|hand tools?|chainsaw|crimping tool|copper press tool|gantry crane|engine hoist|gun safe|biometric.*safe|fingerprint safe|fire extinguisher|garage storage straps?|extension cord organizers?|air compressor|welder|step ladder)\b/gi,
        6,
      ],
      [/chainsaw/gi, 6],
      [/(五金|电动工具|工具箱|扳手|电钻|锂电工具|螺丝刀|万用表|家装五金|水平仪|电烙铁|锯片|电锯|灭火器|保险箱)/gi, 6],
      [
        /\b(herramientas?|taladro|destornillador|llave de trinquete|caja de herramientas|mult[ií]metro|amoladora|nivel l[aá]ser|ferreter[ií]a)\b/gi,
        6,
      ],
    ],
  ],
  [
    '灯具照明',
    [
      [
        /\b(solar torch lamp|solar garden lamp|solar outdoor lamp|solar powered fireworks|solar lights?|solar motion lights?|solar-powered.*light|address light|sensor light|torch lights?|pathway lights?|garden lights?|landscape lights?|outdoor lights?|patio lights?|deck lights?|fence lights?|wall light|wall lamp|porch light|spotlights?|led strip|led lights?|string lights?|fairy lights?|desk lamp|table lamp|floor lamp|wall sconce|night light|ceiling light|chandelier|pendant light|motion sensor light|under cabinet light|grow light|flood light|work light|lantern|lamp shade|neon sign|led bulb)\b/gi,
        6,
      ],
      [/(灯具|照明|太阳能灯|庭院灯|台灯|落地灯|壁灯|吊灯|吸顶灯|小夜灯|感应灯|灯带|氛围灯|串灯|露营灯|补光灯|霓虹灯)/gi, 6],
      [
        /\b(iluminaci[oó]n|l[aá]mpara|foco led|tira led|luz solar|luces de cadena|reflector led|linterna|candelabro|aplique de pared)\b/gi,
        6,
      ],
    ],
  ],
  [
    '庭院园艺',
    [
      [
        /\b(patio|lawn|garden hose|planter|flower pot|raised garden bed|pruning shears|weed puller|greenhouse|bird feeder|sprinkler|pergola|gazebo|hammock|patio umbrella|outdoor rug|mosquito repellent|pest control|garden tools?|compost|trellis|fire pit|bbq grill cover|outdoor bench|leaf blower|carport)\b/gi,
        5,
      ],
      [/(庭院|园艺|花园|花盆|浇花|水管|露台|剪枝|驱虫|喂鸟器|烧烤架|户外家具|草坪|花架)/gi, 5],
      [
        /\b(jard[ií]n|jardiner[ií]a|maceta|manguera|asador|parrilla|hamaca|sombrilla de jard[ií]n|patio y jard[ií]n|repelente|banca para exterior|mesa cuadrada exterior|living de exterior|espantap[aá]jaros|funda mesa picnic)\b/gi,
        6,
      ],
    ],
  ],
  [
    '3C数码',
    [
      [
        /\b(power station|solar power bank|gan-?c? charger|usb-?c|usb c|type-c|charger hub|charging station|surge protector|power strip|bluetooth speaker|wireless speaker|karaoke machine|security camera|trail camera|drone|quadcopter|alkaline batteries|aa & aaa|earbuds|headphones|smartwatch|phone case|screen protector|tablet|ipad|iphone|samsung galaxy|galaxy s\d+|smartphone|portable monitor|keyboard|gaming mouse|webcam|wifi router|ssd|flash drive|power bank|hdmi|ring light|tripod|electronics|cell phones?|projector)\b/gi,
        5,
      ],
      [/(3c|数码|蓝牙音箱|充电宝|户外电源|插线板|排插|摄像头|无人机|充电头|数据线|耳机|电池|消费电子|键盘|鼠标|手机壳|支架|路由器|便携显示器|手机)/gi, 5],
      [
        /\b(electr[oó]nica|aud[ií]fonos|bocina bluetooth|cargador|celular|tel[eé]fono|c[aá]mara de seguridad|reloj inteligente|teclado|rat[oó]n|dron|bater[ií]a externa)\b/gi,
        5,
      ],
    ],
  ],
  [
    '收纳清洁',
    [
      [
        /\b(clothes drying rack|clothesline|drying rack|storage rack|shoe rack|shoe organizer|pants hanger|wardrobe organizer|closet storage|steam cleaner|pressure washer|power washer|cleaning machine|spin mop|mop & bucket|mop pads?|sweeper mop|air purifier|vacuum cleaner|robot vacuum|trash can|laundry basket|storage bin|storage box|shelf organizer|cleaning brush|scrub brush|cleaning sponges?|scrub sponges?|cleaning cloths?|scrub daddy|scrub mommy|toilet bowl cleaner|toilet tank cleaning|clothes hanger|dehumidifier|lint roller|drawer organizer|under sink organizer)\b/gi,
        6,
      ],
      [/(收纳|清洁|晾衣架|鞋架|裤架|整理箱|收纳盒|蒸汽清洁|拖把|空气净化|吸尘器|扫地机|垃圾桶|脏衣篮|除湿机|清洁刷|清洁海绵|洁厕|衣架)/gi, 6],
      [
        /\b(organizador|almacenamiento|limpieza|trapeador|aspiradora|purificador de aire|tendedero|zapatera|bote de basura|cesto de ropa|ganchos para ropa|armario|gabinete|estante grande)\b/gi,
        6,
      ],
    ],
  ],
  [
    '家居厨卫',
    [
      [
        /\b(glass pitcher|water jug|iced tea carafe|cold brew|food storage|lunch box|salt and pepper grinder|kitchen gadget|dinnerware set|wheat straw|dish set|cookware|frying pan|roasting pan|turkey fryer|mixing bowls?|nesting bowls?|knife set|cutting board|blender|juicer|juice extractor|air fryer|coffee maker|thermos|tumbler|baking|kitchenware|utensils|spice rack|bed wedge pillow|sleep pillow|neck pillow|bed pillows?|bed sheet set|sheet set|fitted sheet|pillowcases?|bedding|quilt|comforter|bath towels?|bath sheet|bath mat|diatomite|recliner chair|office chair|desk chair|computer chair|single sofa|curtains?|blanket|duvet|mattress|rug|carpet|cushion|wall heater|space heater|home & kitchen|home decor|furniture|shower head|faucet)\b/gi,
        6,
      ],
      [/(家居|厨卫|厨房|餐具|保鲜盒|饭盒|水壶|研磨器|锅具|烤盘|料理|烘焙|水杯|枕头|床单|四件套|家纺|浴巾|毛巾|地垫|沙发|躺椅|窗帘|被子|家具|卫浴|花洒)/gi, 5],
      [
        /\b(hogar|cocina|muebles|almohada|s[aá]banas|toallas|tapete de ba[nñ]o|sart[eé]n|olla|vajilla|termo|licuadora|freidora de aire|cortinas|cobija|ba[nñ]o|sillas? plegables?|silla gamer|escritorio|mesa plegable|mesa de servicio|mesa ratona|mantel)\b/gi,
        6,
      ],
    ],
  ],
  [
    '美妆个护',
    [
      [
        /\b(blood pressure monitor|first aid kit|trauma medical|medical kit|foot spa|foot bath|massager|massage gun|thermometer|oximeter|posture corrector|mouthguard|electric toothbrush|hair dryer|hair straightener|curling iron|shaver|electric razor|razor blades?|shaving heads?|beard trimmer|grooming|personal care|press-?on nails?|makeup|lipstick|eyeshadow|makeup brush|nail gel|serum|skincare|cosmetics|perfume|parfum|cologne|brightening cream|face cream|moisturizer|collagen|niacinamide|retinol|sunscreen|shampoo|conditioner|body wash|beauty & health|beauty|oral irrigator|facial steamer)\b/gi,
        5,
      ],
      [/(美妆|个护|护肤|健康|穿戴甲|化妆刷|美发|卷发棒|吹风机|理容|剃须|血压计|急救包|足浴|按摩|理疗|护颈|电动牙刷|口红|彩妆|香水|面霜|精华)/gi, 5],
      [
        /\b(belleza|cuidado personal|maquillaje|brochas|u[nñ]as|secadora de cabello|plancha de cabello|rasuradora|masajeador|cepillo el[eé]ctrico|salud|botiqu[ií]n|bauman[oó]metro|tratamiento ojo seco)\b/gi,
        5,
      ],
    ],
  ],
  [
    '运动户外',
    [
      [
        /\b(night vision binoculars|night vision monocular|binoculars|monocular|flint lighter|permanent match|permanent lighter|disposable lighters?|camping|hiking|fishing|tent|sleeping bag|trekking poles?|flashlight|headlamp|outdoor gear|yoga mat|resistance bands?|dumbbell|jump rope|bicycle|electric bike|ebike|bike light|cycling|kayak|golf|pickleball|sports & outdoors|fitness equipment|exercise machine|vibration plate|insulated water bottle|hydration pack|boxing machine|boxing trainer|archery bow|gun holster|concealed carry|picatinny bipod|outdoor shooting)\b/gi,
        5,
      ],
      [/(运动|户外|露营|登山|钓鱼|骑行|健身|瑜伽|帐篷|睡袋|望远镜|打火机|火石|手电筒|头灯|哑铃|弹力带|自行车|匹克球|拳击|射箭)/gi, 5],
      [
        /\b(deportes?|aire libre|campamento|camping|senderismo|pesca|bicicleta|ciclismo|pesas|tapete de yoga|binoculares|casa de campa[nñ]a|saco de dormir)\b/gi,
        5,
      ],
    ],
  ],
  [
    '服饰鞋包',
    [
      [
        /\b(polo shirt|work shirts?|t-shirts?|graphic tee|print tee|shirts?|blouse|cargo pants|tactical pants|wide[- ]?leg trousers?|wide[- ]?leg pants|pajama pants|lounge pants|jogger pants|sleep pants|sports pants|long pants|straight[- ]?leg pants|quick-dry pants|sweatpants|trousers?|pants|joggers?|athletic shorts|running shorts|casual shorts|shorts|sweatshirts?|sweater|pullover|cardigan|hoodies?|jacket|coat|jeans|sundress|dress|skirt|swimsuit|bikini|leggings?|loungewear|activewear|pajamas?|sleepwear|briefs|panties|underwear|lingerie|bra|socks|sneakers|boots|sandals|slippers|flip flops|backpack|handbag|tote bag|crossbody bag|wallet|short sleeve|long sleeve|mens? clothing|womens? clothing|sunglasses|baseball cap|beanie|elf hat|winter hat|hood hat|hooded hat|apparel|fashion|luggage|suitcase)\b/gi,
        5,
      ],
      [/(服饰|鞋包|男装|女装|毛衣|卫衣|裤子|长裤|短裤|休闲裤|运动裤|睡裤|内裤|衬衫|连衣裙|半身裙|运动鞋|凉鞋|拖鞋|背包|手提包|斜挎包|钱包|外套|袜子|内衣|帽子|墨镜|行李箱)/gi, 5],
      [
        /\b(ropa|bolsas|calzado|tenis|zapatos|botas|sandalias|sudadera|chamarra|pantal[oó]n|vestido|camisa|playera|mochila|cartera|bolso|lentes de sol)\b/gi,
        5,
      ],
    ],
  ],
  [
    '母婴玩具',
    [
      [
        /\b(baby stroller|diaper bag|baby clothes|baby monitor|baby bottle|breast pump|high chair|teether|pacifier|crib|swaddle|toddler|maternity|nursing pillow|infant|baby carrier|playpen|baby walker)\b/gi,
        6,
      ],
      [/(母婴|婴儿|宝宝|童装|推车|妈咪包|奶瓶|吸奶器|安抚奶嘴|婴儿床|孕妇|学步车|早教)/gi, 6],
      [/\b(beb[eé]s?|carriola|pa[nñ]alera|biber[oó]n|maternidad|ropa de beb[eé]|cuna|chup[oó]n|monitor de beb[eé])\b/gi, 6],
    ],
  ],
  [
    '玩具配饰',
    [
      [
        /\b(toys? & games?|building blocks?|plush toy|stuffed animal|fidget toy|stress relief toy|rc car|remote control car|action figure|board game|puzzle|dollhouse|lego|educational toys?|party supplies|balloon arch|greeting cards?|pop-?up cards?|gift cards?|jewelry|necklace|bracelet|earrings|ring|hair clips?|keychain|brooch|notebook|spiral bound|lined paper|stationery|wired ribbon)\b/gi,
        5,
      ],
      [/(玩具|潮玩|积木|毛绒|解压|遥控车|拼图|桌游|派对|气球|配饰|饰品|项链|手链|耳环|发夹|钥匙扣|益智|笔记本|文具|丝带)/gi, 5],
      [
        /\b(juguetes?|juegos? de mesa|bloques de construcci[oó]n|peluche|rompecabezas|carro a control remoto|joyer[ií]a|collar|pulsera|aretes|llavero|fiesta|cinta con alambre)\b/gi,
        5,
      ],
    ],
  ],
  [
    '食品日用',
    [
      [
        /\b(fresh produce|grocery|pantry|fresh lime|fresh banana|fresh whole|hass avocados?|sweet potato|yellow onion|garlic bulb|green cilantro|cut green beans|green beans|chicken pot pie|chicken broth|ground beef|lean ground|lunchables|lunchmakers|frozen meal|stuffing mix|reduced fat milk|whole milk|skim milk|bottled.*water|spring water|coffee pods?|k-cup|espresso|cheddar|cheese|yogurt|butter|eggs?|bread|tortillas?|pasta|noodles?|cereal|oatmeal|crackers?|cookies|chocolate|candy|potato chips|snacks?|peanuts|almonds|ketchup|mayonnaise|mustard|olive oil|soy sauce|seasoning|spices?|paper towels?|toilet paper|bathroom paper|facial tissue|trash bags?|laundry detergent|dish soap|bleach|great value)\b/gi,
        5,
      ],
      [/(食品|日用|生鲜|零食|饮料|粮油|调味|牛奶|速食|日用品|纸巾|卫生纸|垃圾袋|洗衣液|洗洁精)/gi, 5],
      [/\b(despensa|alimentos?|bebidas?|botanas?|leche|galletas?|papel higi[eé]nico|detergente)\b/gi, 5],
    ],
  ],
];

const SITE_WIDE_TREND_RE = /(全站趋势|飙升热销|best\s*sellers?|top\s*trending|movers\s*&\s*shakers|热销总榜)/i;

/** Validate & normalize a category name (1..40 chars, rejects commas). Throws Error on invalid input. */
export function validateCategoryName(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) throw new Error('分类名称不能为空');
  if (cleaned.length > 40) throw new Error('分类名称不能超过 40 个字符');
  if (cleaned.includes(',')) throw new Error('分类名称不能包含英文逗号 ","');
  return cleaned;
}

/** Parse a comma-separated ?category= query param into deduplicated clean names. */
export function parseCategoryFilter(raw?: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const cleaned = part.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.toLowerCase() === 'all' || cleaned === '全部分类') continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

/** Map preset / raw track categoryGroup into a canonical category name. */
export function normalizeTrackCategoryGroup(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === UNCATEGORIZED) return null;
  if (PRESET_GROUP_MAP[cleaned]) return PRESET_GROUP_MAP[cleaned];
  if (STANDARD_SET.has(cleaned)) return cleaned;
  // Try first segment before separator (e.g. '家居细分·跨境')
  const firstSeg = cleaned.split(/[·>\/|]/)[0]?.trim();
  if (firstSeg && PRESET_GROUP_MAP[firstSeg]) return PRESET_GROUP_MAP[firstSeg];
  const inferred = inferCategoryFromText(cleaned);
  if (inferred) return inferred;
  return cleaned.slice(0, 40);
}

/** Weighted keyword classifier over EN/ZH/ES/PT text with 2x boost on the first 80 chars. */
export function inferCategoryFromText(text?: string | null): StandardCategory | null {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const head = clean.slice(0, 80);
  const tail = clean.slice(80);

  let bestCat: StandardCategory | null = null;
  let bestScore = 0;

  for (const [cat, patterns] of CATEGORY_RULES) {
    let score = 0;
    for (const [pat, weight] of patterns) {
      const headHits = head.match(pat)?.length ?? 0;
      const tailHits = tail ? (tail.match(pat)?.length ?? 0) : 0;
      score += headHits * weight * 2 + tailHits * weight;
    }
    if (score > bestScore) {
      bestScore = score;
      bestCat = cat;
    }
  }
  return bestCat;
}

function normalizeAiCategory(aiCategoryStd?: string | null): string | null {
  if (!aiCategoryStd) return null;
  const cleaned = aiCategoryStd.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === UNCATEGORIZED) return null;
  const l1 = cleaned.split(/\s*[>\/|·]\s*/)[0]?.trim() ?? '';
  if (!l1 || l1 === UNCATEGORIZED) return null;
  if (PRESET_GROUP_MAP[l1]) return PRESET_GROUP_MAP[l1];
  if (STANDARD_SET.has(l1)) return l1;
  const inferred = inferCategoryFromText(cleaned);
  if (inferred) return inferred;
  return l1.replace(/,/g, ' ').slice(0, 40);
}

function inferFromTrack(trackCategoryGroup?: string | null, trackName?: string | null): string | null {
  const normGroup = normalizeTrackCategoryGroup(trackCategoryGroup);
  if (normGroup) return normGroup;
  if (!trackName) return null;
  const cleanName = trackName.replace(/\s+/g, ' ').trim();
  if (!cleanName) return null;
  const matched = inferCategoryFromText(cleanName);
  if (matched) return matched;
  if (SITE_WIDE_TREND_RE.test(cleanName)) return SITE_WIDE_TREND;
  return null;
}

const GENERIC_TRACK_GROUPS = new Set<string>([SITE_WIDE_TREND, '食品日用']);

/**
 * Resolve product category deterministically with priority:
 *   1. manual (non-empty user override)
 *   2. ai (L1 from product_ai_profiles.category_std)
 *   3. specific track (non-'全站趋势' / non-'食品日用' track category_group / track name)
 *   4. path (bilingual EN/ZH/ES match on category_path)
 *   5. rule (weighted EN/ZH/ES title classifier)
 *   6. broad track fallback ('食品日用' or '全站趋势' when product signals didn't identify cookware/cleaning/etc.)
 *   7. '未分类'
 */
export function resolveProductCategory(input: ResolveCategoryInput): ResolvedCategory {
  let categoryAuto: string = UNCATEGORIZED;
  let autoSource: CategorySource = 'uncategorized';

  const aiCat = normalizeAiCategory(input.aiCategoryStd);
  const trackCat = inferFromTrack(input.trackCategoryGroup, input.trackName);
  const specificTrackCat = trackCat && !GENERIC_TRACK_GROUPS.has(trackCat) ? trackCat : null;
  const pathCat = inferCategoryFromText(input.categoryPath);
  const ruleCat = inferCategoryFromText(input.title);

  if (aiCat) {
    categoryAuto = aiCat;
    autoSource = 'ai';
  } else if (specificTrackCat) {
    categoryAuto = specificTrackCat;
    autoSource = 'track';
  } else if (pathCat) {
    categoryAuto = pathCat;
    autoSource = 'path';
  } else if (ruleCat) {
    categoryAuto = ruleCat;
    autoSource = 'rule';
  } else if (trackCat && GENERIC_TRACK_GROUPS.has(trackCat)) {
    categoryAuto = trackCat;
    autoSource = 'track';
  }

  const manual = input.manual ? input.manual.replace(/\s+/g, ' ').trim() : '';
  if (manual) {
    return {
      category: manual,
      categorySource: 'manual',
      categoryAuto,
    };
  }

  return {
    category: categoryAuto,
    categorySource: autoSource,
    categoryAuto,
  };
}

/** Merge built-in standard categories with user custom categories ('未分类' always last). */
export function buildAllCategories(customCategories: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of STANDARD_CATEGORIES) {
    if (c === UNCATEGORIZED) continue;
    seen.add(c);
    out.push(c);
  }
  for (const raw of customCategories) {
    const c = raw.replace(/\s+/g, ' ').trim();
    if (!c || c === UNCATEGORIZED || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  out.push(UNCATEGORIZED);
  return out;
}
