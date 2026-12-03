"""Global IGS/MGEX station catalog with continent, country, coordinates, and online refresh."""
import json
from pathlib import Path
from atomic_io import dump as atomic_dump

IGS_NETWORK_URL = 'https://files.igs.org/pub/station/general/IGSNetwork.json'

CONTINENT_NAMES = {
    'AS': '亚洲',
    'EU': '欧洲',
    'NA': '北美洲',
    'SA': '南美洲',
    'OC': '大洋洲',
    'AF': '非洲',
    'AN': '南极洲',
}

# ISO-3166-1 alpha-3 -> (continent_code, Chinese_name)
COUNTRY_MAP = {
    'CHN': ('AS', '中国'), 'HKG': ('AS', '中国香港'), 'MAC': ('AS', '中国澳门'), 'TWN': ('AS', '中国台湾'),
    'JPN': ('AS', '日本'), 'KOR': ('AS', '韩国'), 'MNG': ('AS', '蒙古'), 'SGP': ('AS', '新加坡'),
    'MYS': ('AS', '马来西亚'), 'THA': ('AS', '泰国'), 'VNM': ('AS', '越南'), 'PHL': ('AS', '菲律宾'),
    'IDN': ('AS', '印度尼西亚'), 'IND': ('AS', '印度'), 'LKA': ('AS', '斯里兰卡'), 'NPL': ('AS', '尼泊尔'),
    'BTN': ('AS', '不丹'), 'BGD': ('AS', '孟加拉国'), 'PAK': ('AS', '巴基斯坦'), 'KAZ': ('AS', '哈萨克斯坦'),
    'UZB': ('AS', '乌兹别克斯坦'), 'KGZ': ('AS', '吉尔吉斯斯坦'), 'TJK': ('AS', '塔吉克斯坦'),
    'ARE': ('AS', '阿联酋'), 'SAU': ('AS', '沙特阿拉伯'), 'QAT': ('AS', '卡塔尔'), 'OMN': ('AS', '阿曼'),
    'ISR': ('AS', '以色列'), 'JOR': ('AS', '约旦'), 'IRQ': ('AS', '伊拉克'), 'IRN': ('AS', '伊朗'),
    'TUR': ('AS', '土耳其'), 'CYP': ('EU', '塞浦路斯'), 'ARM': ('AS', '亚美尼亚'), 'GEO': ('AS', '格鲁吉亚'),
    'AZE': ('AS', '阿塞拜疆'), 'MDV': ('AS', '马尔代夫'), 'BRN': ('AS', '文莱'), 'LAO': ('AS', '老挝'),
    'KHM': ('AS', '柬埔寨'), 'MMR': ('AS', '缅甸'), 'TLS': ('AS', '东帝汶'),
    'DEU': ('EU', '德国'), 'FRA': ('EU', '法国'), 'GBR': ('EU', '英国'), 'ITA': ('EU', '意大利'),
    'ESP': ('EU', '西班牙'), 'PRT': ('EU', '葡萄牙'), 'CHE': ('EU', '瑞士'), 'AUT': ('EU', '奥地利'),
    'NLD': ('EU', '荷兰'), 'BEL': ('EU', '比利时'), 'LUX': ('EU', '卢森堡'), 'POL': ('EU', '波兰'),
    'CZE': ('EU', '捷克'), 'SVK': ('EU', '斯洛伐克'), 'HUN': ('EU', '匈牙利'), 'SWE': ('EU', '瑞典'),
    'NOR': ('EU', '挪威'), 'FIN': ('EU', '芬兰'), 'DNK': ('EU', '丹麦'), 'ISL': ('EU', '冰岛'),
    'GRL': ('NA', '格陵兰'), 'IRL': ('EU', '爱尔兰'), 'GRC': ('EU', '希腊'), 'ROU': ('EU', '罗马尼亚'),
    'BGR': ('EU', '保加利亚'), 'HRV': ('EU', '克罗地亚'), 'SVN': ('EU', '斯洛文尼亚'), 'SRB': ('EU', '塞尔维亚'),
    'BIH': ('EU', '波黑'), 'MKD': ('EU', '北马其顿'), 'ALB': ('EU', '阿尔巴尼亚'), 'EST': ('EU', '爱沙尼亚'),
    'LVA': ('EU', '拉脱维亚'), 'LTU': ('EU', '立陶宛'), 'UKR': ('EU', '乌克兰'), 'MDA': ('EU', '摩尔多瓦'),
    'BLR': ('EU', '白俄罗斯'), 'RUS': ('EU', '俄罗斯'), 'MLT': ('EU', '马耳他'), 'GIB': ('EU', '直布罗陀'),
    'FRO': ('EU', '法罗群岛'),
    'USA': ('NA', '美国'), 'CAN': ('NA', '加拿大'), 'MEX': ('NA', '墨西哥'), 'GTM': ('NA', '危地马拉'),
    'SLV': ('NA', '萨尔瓦多'), 'HND': ('NA', '洪都拉斯'), 'NIC': ('NA', '尼加拉瓜'), 'CRI': ('NA', '哥斯达黎加'),
    'PAN': ('NA', '巴拿马'), 'CUB': ('NA', '古巴'), 'JAM': ('NA', '牙买加'), 'HTI': ('NA', '海地'),
    'DOM': ('NA', '多米尼加'), 'PRI': ('NA', '波多黎各'), 'VIR': ('NA', '美属维尔京'), 'GLP': ('NA', '瓜德罗普'),
    'MTQ': ('NA', '马提尼克'), 'BRB': ('NA', '巴巴多斯'), 'BMU': ('NA', '百慕大'), 'CYM': ('NA', '开曼群岛'),
    'ABW': ('SA', '阿鲁巴'), 'CUW': ('SA', '库拉索'), 'BHS': ('NA', '巴哈马'), 'TCA': ('NA', '特克斯和凯科斯'),
    'BLZ': ('NA', '伯利兹'), 'VGB': ('NA', '英属维尔京'), 'KNA': ('NA', '圣基茨'), 'LCA': ('NA', '圣卢西亚'),
    'BRA': ('SA', '巴西'), 'ARG': ('SA', '阿根廷'), 'CHL': ('SA', '智利'), 'PER': ('SA', '秘鲁'),
    'COL': ('SA', '哥伦比亚'), 'ECU': ('SA', '厄瓜多尔'), 'VEN': ('SA', '委内瑞拉'), 'BOL': ('SA', '玻利维亚'),
    'PRY': ('SA', '巴拉圭'), 'URY': ('SA', '乌拉圭'), 'GUY': ('SA', '圭亚那'), 'SUR': ('SA', '苏里南'),
    'GUF': ('SA', '法属圭亚那'), 'FLK': ('SA', '福克兰群岛'),
    'AUS': ('OC', '澳大利亚'), 'NZL': ('OC', '新西兰'), 'PNG': ('OC', '巴布亚新几内亚'), 'FJI': ('OC', '斐济'),
    'NCL': ('OC', '新喀里多尼亚'), 'PYF': ('OC', '法属波利尼西亚'), 'GUM': ('OC', '关岛'), 'ASM': ('OC', '美属萨摩亚'),
    'WSM': ('OC', '萨摩亚'), 'TON': ('OC', '汤加'), 'VUT': ('OC', '瓦努阿图'), 'SLB': ('OC', '所罗门群岛'),
    'KIR': ('OC', '基里巴斯'), 'MHL': ('OC', '马绍尔群岛'), 'FSM': ('OC', '密克罗尼西亚'), 'PLW': ('OC', '帕劳'),
    'NRU': ('OC', '瑙鲁'), 'TUV': ('OC', '图瓦卢'), 'COK': ('OC', '库克群岛'), 'NIU': ('OC', '纽埃'),
    'WLF': ('OC', '瓦利斯和富图纳'), 'MNP': ('OC', '北马里亚纳'),
    'ZAF': ('AF', '南非'), 'NAM': ('AF', '纳米比亚'), 'BWA': ('AF', '博茨瓦纳'), 'ZWE': ('AF', '津巴布韦'),
    'ZMB': ('AF', '赞比亚'), 'MOZ': ('AF', '莫桑比克'), 'MDG': ('AF', '马达加斯加'), 'MUS': ('AF', '毛里求斯'),
    'REU': ('AF', '留尼汪'), 'MYT': ('AF', '马约特'), 'SYC': ('AF', '塞舌尔'), 'KEN': ('AF', '肯尼亚'),
    'TZA': ('AF', '坦桑尼亚'), 'UGA': ('AF', '乌干达'), 'RWA': ('AF', '卢旺达'), 'ETH': ('AF', '埃塞俄比亚'),
    'DJI': ('AF', '吉布提'), 'EGY': ('AF', '埃及'), 'MAR': ('AF', '摩洛哥'), 'DZA': ('AF', '阿尔及利亚'),
    'TUN': ('AF', '突尼斯'), 'NGA': ('AF', '尼日利亚'), 'GHA': ('AF', '加纳'), 'CIV': ('AF', '科特迪瓦'),
    'SEN': ('AF', '塞内加尔'), 'CPV': ('AF', '佛得角'), 'CMR': ('AF', '喀麦隆'), 'GAB': ('AF', '加蓬'),
    'COG': ('AF', '刚果（布）'), 'COD': ('AF', '刚果（金）'), 'AGO': ('AF', '安哥拉'), 'BEN': ('AF', '贝宁'),
    'BFA': ('AF', '布基纳法索'), 'MLI': ('AF', '马里'), 'NER': ('AF', '尼日尔'), 'TCD': ('AF', '乍得'),
    'SDN': ('AF', '苏丹'), 'MWI': ('AF', '马拉维'), 'SHN': ('AF', '圣赫勒拿'), 'IOT': ('AS', '英属印度洋领地'),
    'ATA': ('AN', '南极洲'), 'ATF': ('AN', '法属南部领地'),
}

SYSTEM_SHORT = {
    'GPS': 'G',
    'GLO': 'R',
    'GAL': 'E',
    'BDS': 'C',
    'QZSS': 'J',
    'IRNSS': 'I',
    'NavIC': 'I',
    'SBAS': 'S',
}


def infer_continent(country_iso: str, lat: float, lon: float):
    if lat <= -60.0 or country_iso in ('ATA', 'ATF'):
        return 'AN', CONTINENT_NAMES['AN'], COUNTRY_MAP.get(country_iso, ('AN', country_iso or '南极科考站'))[1]
    if country_iso == 'RUS' and lon >= 60.0:
        return 'AS', CONTINENT_NAMES['AS'], '俄罗斯（亚洲区）'
    if country_iso in COUNTRY_MAP:
        cont, cname = COUNTRY_MAP[country_iso]
        return cont, CONTINENT_NAMES[cont], cname
    # Geographic bounding-box fallback for territories/islands
    if 34.0 <= lat <= 72.0 and -25.0 <= lon <= 45.0:
        cont = 'EU'
    elif -36.0 <= lat <= 37.0 and -20.0 <= lon <= 52.0:
        cont = 'AF'
    elif -50.0 <= lat <= 0.0 and 110.0 <= lon <= 180.0:
        cont = 'OC'
    elif -56.0 <= lat <= 13.0 and -85.0 <= lon <= -32.0:
        cont = 'SA'
    elif 7.0 <= lat <= 84.0 and -170.0 <= lon <= -50.0:
        cont = 'NA'
    elif -25.0 <= lat <= 25.0 and (lon >= 130.0 or lon <= -120.0):
        cont = 'OC'
    else:
        cont = 'AS'
    return cont, CONTINENT_NAMES[cont], country_iso or '国际测站'


def parse_igs_network_json(raw_dict: dict) -> list[dict]:
    stations = []
    for site_id, info in raw_dict.items():
        if not isinstance(site_id, str) or len(site_id) < 4 or not isinstance(info, dict):
            continue
        site_id = site_id.strip().upper()
        code = site_id[:4]
        iso3 = (str(info.get('CountryOrRegion') or '') or site_id[-3:]).strip().upper()
        try:
            lat = round(float(info.get('Latitude', 0.0)), 4)
            lon = round(float(info.get('Longitude', 0.0)), 4)
            height = round(float(info.get('Height', 0.0)), 2)
        except (TypeError, ValueError):
            continue
        if lon > 180.0:
            lon = round(lon - 360.0, 4)
        try:
            xyz = [round(float(info.get(k, 0.0)), 3) for k in ('X', 'Y', 'Z')]
        except (TypeError, ValueError):
            xyz = [0.0, 0.0, 0.0]
        rec = info.get('Receiver') if isinstance(info.get('Receiver'), dict) else {}
        ant = info.get('Antenna') if isinstance(info.get('Antenna'), dict) else {}
        raw_sys = str(rec.get('SatelliteSystem') or 'GPS')
        systems = []
        for token in raw_sys.replace('/', '+').replace(',', '+').split('+'):
            short = SYSTEM_SHORT.get(token.strip())
            if short and short not in systems:
                systems.append(short)
        if not systems:
            systems = ['G']
        cont, cont_name, country_name = infer_continent(iso3, lat, lon)
        stations.append({
            'id': site_id,
            'code': code,
            'country': iso3,
            'countryName': country_name,
            'continent': cont,
            'continentName': cont_name,
            'lat': lat,
            'lon': lon,
            'height': height,
            'xyz': xyz,
            'systems': systems,
            'receiver': str(rec.get('Name') or '').strip(),
            'antenna': str(ant.get('Name') or '').strip(),
        })
    stations.sort(key=lambda s: s['id'])
    return stations


def bundled_path() -> Path:
    return Path(__file__).resolve().parent / 'stations.json'


def load_stations(cache_dir: Path | None = None) -> dict:
    candidates = []
    if cache_dir:
        candidates.append(Path(cache_dir) / 'stations.json')
    candidates.append(bundled_path())
    for p in candidates:
        if p.is_file():
            try:
                payload = json.loads(p.read_text(encoding='utf-8'))
                if isinstance(payload, dict) and isinstance(payload.get('stations'), list) and payload['stations']:
                    return payload
            except (OSError, ValueError):
                continue
    return {'updatedAt': '', 'source': 'empty', 'stations': []}


def refresh_stations(cache_dir: Path, router) -> dict:
    raw = router.fetch_bytes(IGS_NETWORK_URL, timeout=20)
    parsed = json.loads(raw.decode('utf-8', errors='replace'))
    stations = parse_igs_network_json(parsed)
    if len(stations) < 100:
        raise ValueError('下载的测站表记录过少，保留原本地测站表')
    from datetime import datetime, timezone
    payload = {
        'updatedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'source': IGS_NETWORK_URL,
        'count': len(stations),
        'stations': stations,
    }
    target = Path(cache_dir) / 'stations.json'
    target.parent.mkdir(parents=True, exist_ok=True)
    atomic_dump(target, payload)
    return payload
