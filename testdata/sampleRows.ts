// Rows of the sample tables, in the column order of `COLUMNS`. HR follows
// Oracle's HR sample schema (abridged); SALES is generated so paging has
// something to page through. Dates are in Oracle's default text form.
export type Cell = number | string | null;

const day = (date: string) => `${date} 00:00:00`;

const EMPLOYEES: Cell[][] = [
  [100, "Steven", "King", "SKING", "515.123.4567", day("2003-06-17"), "AD_PRES", 24000, null, null, 90],
  [101, "Neena", "Yang", "NYANG", "515.123.4568", day("2005-09-21"), "AD_VP", 17000, null, 100, 90],
  [102, "Lex", "Garcia", "LGARCIA", "515.123.4569", day("2001-01-13"), "AD_VP", 17000, null, 100, 90],
  [103, "Alexander", "James", "AJAMES", "590.423.4567", day("2006-01-03"), "IT_PROG", 9000, null, 102, 60],
  [104, "Bruce", "Miller", "BMILLER", "590.423.4568", day("2007-05-21"), "IT_PROG", 6000, null, 103, 60],
  [105, "David", "Williams", "DWILLIAMS", "590.423.4569", day("2005-06-25"), "IT_PROG", 4800, null, 103, 60],
  [106, "Valli", "Jackson", "VJACKSON", "590.423.4560", day("2006-02-05"), "IT_PROG", 4800, null, 103, 60],
  [107, "Diana", "Nguyen", "DNGUYEN", "590.423.5567", day("2007-02-07"), "IT_PROG", 4200, null, 103, 60],
  [108, "Nancy", "Gruenberg", "NGRUENBE", "515.124.4569", day("2002-08-17"), "FI_MGR", 12008, null, 101, 100],
  [109, "Daniel", "Faviet", "DFAVIET", "515.124.4169", day("2002-08-16"), "FI_ACCOUNT", 9000, null, 108, 100],
  [110, "John", "Chen", "JCHEN", "515.124.4269", day("2005-09-28"), "FI_ACCOUNT", 8200, null, 108, 100],
  [120, "Matthew", "Weiss", "MWEISS", "650.123.1234", day("2004-07-18"), "ST_CLERK", 8000, null, 100, 50],
  [121, "Adam", "Fripp", "AFRIPP", "650.123.2234", day("2005-04-10"), "ST_CLERK", 8200, null, 100, 50],
  [125, "Julia", "Nayer", "JNAYER", "650.124.1214", day("2005-07-16"), "ST_CLERK", 3200, null, 120, 50],
  [126, "Irene", "Mikkilineni", "IMIKKILI", "650.124.1224", day("2006-09-28"), "ST_CLERK", 2700, null, 120, 50],
  [145, "John", "Russell", "JRUSSEL", "011.44.1344.429268", day("2004-10-01"), "SA_MAN", 14000, 0.4, 100, 80],
  [146, "Karen", "Partners", "KPARTNER", "011.44.1344.467268", day("2005-01-05"), "SA_MAN", 13500, 0.3, 100, 80],
  [150, "Peter", "Tucker", "PTUCKER", "011.44.1344.129268", day("2005-01-30"), "SA_REP", 10000, 0.3, 145, 80],
  [151, "David", "Bernstein", "DBERNSTE", "011.44.1344.345268", day("2005-03-24"), "SA_REP", 9500, 0.25, 145, 80],
  [178, "Kimberely", "Grant", "KGRANT", "011.44.1644.429263", day("2007-05-24"), "SA_REP", 7000, 0.15, 145, null],
  [200, "Jennifer", "Whalen", "JWHALEN", "515.123.4444", day("2003-09-17"), "AD_ASST", 4400, null, 101, 10],
  [201, "Michael", "Martinez", "MMARTINE", "515.123.5555", day("2004-02-17"), "MK_MAN", 13000, null, 100, 20],
];

const DEPARTMENTS: Cell[][] = [
  [10, "Administration", 200, 1700],
  [20, "Marketing", 201, 1800],
  [40, "Human Resources", null, 2400],
  [50, "Shipping", 121, 1500],
  [60, "IT", 103, 1400],
  [80, "Sales", 145, 2500],
  [90, "Executive", 100, 1700],
  [100, "Finance", 108, 1700],
  [110, "Accounting", null, 1700],
];

const JOBS: Cell[][] = [
  ["AD_PRES", "President", 20080, 40000],
  ["AD_VP", "Administration Vice President", 15000, 30000],
  ["AD_ASST", "Administration Assistant", 3000, 6000],
  ["FI_MGR", "Finance Manager", 8200, 16000],
  ["FI_ACCOUNT", "Accountant", 4200, 9000],
  ["IT_PROG", "Programmer", 4000, 10000],
  ["MK_MAN", "Marketing Manager", 9000, 15000],
  ["SA_MAN", "Sales Manager", 10000, 20080],
  ["SA_REP", "Sales Representative", 6000, 12008],
  ["ST_CLERK", "Stock Clerk", 2008, 5000],
];

const LOCATIONS: Cell[][] = [
  [1400, "2014 Jabberwocky Rd", "26192", "Southlake", "Texas", "US"],
  [1500, "2011 Interiors Blvd", "99236", "South San Francisco", "California", "US"],
  [1700, "2004 Charade Rd", "98199", "Seattle", "Washington", "US"],
  [1800, "147 Spadina Ave", "M5V 2L7", "Toronto", "Ontario", "CA"],
  [2400, "8204 Arthur St", null, "London", null, "UK"],
  [2500, "Magdalen Centre, The Oxford Science Park", "OX9 9ZB", "Oxford", "Oxford", "UK"],
  [2700, "Schwanthalerstr. 7031", "80925", "Munich", "Bavaria", "DE"],
];

const COUNTRIES: Cell[][] = [
  ["AR", "Argentina", 2], ["AU", "Australia", 3], ["BR", "Brazil", 2], ["CA", "Canada", 2],
  ["CH", "Switzerland", 1], ["CN", "China", 3], ["DE", "Germany", 1], ["EG", "Egypt", 4],
  ["FR", "France", 1], ["IN", "India", 3], ["IT", "Italy", 1], ["JP", "Japan", 3],
  ["MX", "Mexico", 2], ["SG", "Singapore", 3], ["UK", "United Kingdom", 1], ["US", "United States of America", 2],
];

const REGIONS: Cell[][] = [[1, "Europe"], [2, "Americas"], [3, "Asia"], [4, "Middle East and Africa"]];

// EMP_DETAILS_VIEW joins employees to their department, job and location.
const EMP_DETAILS_VIEW: Cell[][] = EMPLOYEES.flatMap((e) => {
  const department = DEPARTMENTS.find((d) => d[0] === e[10]);
  const job = JOBS.find((j) => j[0] === e[6]);
  const location = department && LOCATIONS.find((l) => l[0] === department[3]);
  if (!department || !job || !location) return [];
  return [[e[0], e[1], e[2], e[7], department[1], job[1], location[3]]];
});

const pad = (n: number) => String(n).padStart(2, "0");
const FIRST = ["Ava", "Liam", "Mia", "Noah", "Zoe", "Ethan", "Lena", "Oscar", "Iris", "Hugo"];
const LAST = ["Chen", "Ito", "Kowalski", "Silva", "Novak", "Okafor"];

const CUSTOMERS: Cell[][] = Array.from({ length: 60 }, (_, i) => {
  const name = `${FIRST[i % FIRST.length]} ${LAST[i % LAST.length]}`;
  const email = i % 7 === 3 ? null : `${name.toLowerCase().replace(" ", ".")}${i + 1}@example.com`;
  const created = `2025-${pad(1 + ((i * 5) % 12))}-${pad(1 + ((i * 7) % 28))} ${pad(8 + (i % 10))}:${pad((i * 13) % 60)}:00.000000`;
  return [i + 1, name, email, created];
});

const STATUSES = ["NEW", "PAID", "PAID", "SHIPPED", "DONE", "DONE", "CANCELLED"];

const ORDERS: Cell[][] = Array.from({ length: 230 }, (_, i) => {
  const status = STATUSES[i % STATUSES.length];
  const total = status === "NEW" && i % 3 === 0 ? null : Math.round(((i * 37) % 900) * 100 + 1990) / 100;
  return [1001 + i, 1 + ((i * 13) % 60), day(`2025-${pad(1 + (i % 12))}-${pad(1 + ((i * 3) % 28))}`), status, total];
});

const PRODUCTS: [string, number][] = [["KB-101", 49.9], ["MS-220", 19.5], ["MN-270", 239], ["DK-010", 129], ["CB-005", 8.9]];

const ORDER_ITEMS: Cell[][] = ORDERS.slice(0, 120).flatMap((order, i) =>
  Array.from({ length: 1 + (i % 3) }, (_, line) => {
    const [code, price] = PRODUCTS[(i + line) % PRODUCTS.length];
    return [order[0], line + 1, code, 1 + ((i + line) % 5), price];
  }),
);

export const ROWS: Record<string, Cell[][]> = {
  "HR.EMPLOYEES": EMPLOYEES,
  "HR.DEPARTMENTS": DEPARTMENTS,
  "HR.JOBS": JOBS,
  "HR.LOCATIONS": LOCATIONS,
  "HR.COUNTRIES": COUNTRIES,
  "HR.REGIONS": REGIONS,
  "HR.EMP_DETAILS_VIEW": EMP_DETAILS_VIEW,
  "SALES.CUSTOMERS": CUSTOMERS,
  "SALES.ORDERS": ORDERS,
  "SALES.ORDER_ITEMS": ORDER_ITEMS,
};
