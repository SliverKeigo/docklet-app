// The tables of the test database the app tests connect to: Oracle's HR
// sample schema (abridged) and a generated SALES schema to page through.
import type { ColumnInfo } from "../src/types/database";

export const SCHEMAS: Record<string, { tables: string[]; views: string[] }> = {
  HR: { tables: ["COUNTRIES", "DEPARTMENTS", "EMPLOYEES", "JOBS", "LOCATIONS", "REGIONS"], views: ["EMP_DETAILS_VIEW"] },
  SALES: { tables: ["CUSTOMERS", "ORDERS", "ORDER_ITEMS"], views: [] },
};

// Columns of the sample tables, as `describeTable` would return them.
const col = (name: string, dataType: string, flags = "", defaultValue: string | null = null): ColumnInfo => ({
  name,
  dataType,
  nullable: !flags.includes("nn") && !flags.includes("pk"),
  primaryKey: flags.includes("pk"),
  defaultValue,
});

export const COLUMNS: Record<string, ColumnInfo[]> = {
  "HR.REGIONS": [col("REGION_ID", "NUMBER", "pk"), col("REGION_NAME", "VARCHAR2(25)")],
  "HR.COUNTRIES": [col("COUNTRY_ID", "CHAR(2)", "pk"), col("COUNTRY_NAME", "VARCHAR2(40)"), col("REGION_ID", "NUMBER")],
  "HR.LOCATIONS": [
    col("LOCATION_ID", "NUMBER(4)", "pk"),
    col("STREET_ADDRESS", "VARCHAR2(40)"),
    col("POSTAL_CODE", "VARCHAR2(12)"),
    col("CITY", "VARCHAR2(30)", "nn"),
    col("STATE_PROVINCE", "VARCHAR2(25)"),
    col("COUNTRY_ID", "CHAR(2)"),
  ],
  "HR.DEPARTMENTS": [
    col("DEPARTMENT_ID", "NUMBER(4)", "pk"),
    col("DEPARTMENT_NAME", "VARCHAR2(30)", "nn"),
    col("MANAGER_ID", "NUMBER(6)"),
    col("LOCATION_ID", "NUMBER(4)"),
  ],
  "HR.JOBS": [
    col("JOB_ID", "VARCHAR2(10)", "pk"),
    col("JOB_TITLE", "VARCHAR2(35)", "nn"),
    col("MIN_SALARY", "NUMBER(6)"),
    col("MAX_SALARY", "NUMBER(6)"),
  ],
  "HR.EMPLOYEES": [
    col("EMPLOYEE_ID", "NUMBER(6)", "pk"),
    col("FIRST_NAME", "VARCHAR2(20)"),
    col("LAST_NAME", "VARCHAR2(25)", "nn"),
    col("EMAIL", "VARCHAR2(25)", "nn"),
    col("PHONE_NUMBER", "VARCHAR2(20)"),
    col("HIRE_DATE", "DATE", "nn", "SYSDATE"),
    col("JOB_ID", "VARCHAR2(10)", "nn"),
    col("SALARY", "NUMBER(8,2)"),
    col("COMMISSION_PCT", "NUMBER(2,2)"),
    col("MANAGER_ID", "NUMBER(6)"),
    col("DEPARTMENT_ID", "NUMBER(4)"),
  ],
  "HR.EMP_DETAILS_VIEW": [
    col("EMPLOYEE_ID", "NUMBER(6)", "nn"),
    col("FIRST_NAME", "VARCHAR2(20)"),
    col("LAST_NAME", "VARCHAR2(25)", "nn"),
    col("SALARY", "NUMBER(8,2)"),
    col("DEPARTMENT_NAME", "VARCHAR2(30)", "nn"),
    col("JOB_TITLE", "VARCHAR2(35)", "nn"),
    col("CITY", "VARCHAR2(30)", "nn"),
  ],
  "SALES.CUSTOMERS": [
    col("CUSTOMER_ID", "NUMBER(10)", "pk"),
    col("NAME", "VARCHAR2(100)", "nn"),
    col("EMAIL", "VARCHAR2(120)"),
    col("CREATED_AT", "TIMESTAMP(6)", "nn", "SYSTIMESTAMP"),
  ],
  "SALES.ORDERS": [
    col("ORDER_ID", "NUMBER(12)", "pk"),
    col("CUSTOMER_ID", "NUMBER(10)", "nn"),
    col("ORDER_DATE", "DATE", "nn", "SYSDATE"),
    col("STATUS", "VARCHAR2(16)", "nn", "'NEW'"),
    col("TOTAL", "NUMBER(12,2)"),
  ],
  "SALES.ORDER_ITEMS": [
    col("ORDER_ID", "NUMBER(12)", "pk"),
    col("LINE_NO", "NUMBER(4)", "pk"),
    col("PRODUCT_CODE", "VARCHAR2(32)", "nn"),
    col("QUANTITY", "NUMBER(6)", "nn", "1"),
    col("UNIT_PRICE", "NUMBER(10,2)", "nn"),
  ],
};
