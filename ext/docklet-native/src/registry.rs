//! Holds one driver per database kind and remembers which driver owns each
//! open connection. Knows nothing about Native Shell; `lib.rs` adapts it.
//! The drivers change at run time, as the user installs, turns on and off,
//! and sets up drivers (`load`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};

use docklet_driver_api::{
    ConnectionConfig, ConnectionId, ConnectionSummary, DatabaseDriver, DatabaseError, DatabaseKind,
    QueryId, QueryRequest, QueryResult, SchemaInfo, Secret, TableDescription, TableDetails, TableInfo,
};
use docklet_driver_api::protocol::RemoteDriver;
use futures_executor::block_on;

use crate::drivers::{DriverInfo, Status};

/// A driver, with what it was made from: the same fingerprint keeps it (and
/// its process and connections) across `load`.
struct Loaded {
    fingerprint: String,
    driver: Arc<dyn DatabaseDriver>,
}

pub struct DriverRegistry {
    drivers: RwLock<HashMap<DatabaseKind, Loaded>>,
    connections: Mutex<HashMap<ConnectionId, DatabaseKind>>,
}

impl DriverRegistry {
    pub fn new() -> Self {
        Self {
            drivers: RwLock::new(HashMap::new()),
            connections: Mutex::new(HashMap::new()),
        }
    }

    /// Serves the ready drivers among `installed`, each in a process of its own.
    /// A driver turned off, removed or set up anew drops its process and its
    /// open connections.
    pub fn load(&self, installed: &[DriverInfo]) {
        let mut drivers = self.drivers.write().expect("driver table poisoned");
        let mut next = HashMap::new();
        // Kinds whose driver is a new process now (updated, set up anew):
        // their connections were the old process's.
        let mut replaced = Vec::new();
        for info in installed.iter().filter(|d| d.status == Status::Ready) {
            let fingerprint = info.fingerprint();
            let kept = drivers.remove(&info.manifest.kind).filter(|loaded| {
                let same = loaded.fingerprint == fingerprint;
                if !same {
                    replaced.push(info.manifest.kind);
                }
                same
            });
            let loaded = kept.unwrap_or_else(|| {
                let info = info.clone();
                Loaded {
                    fingerprint,
                    driver: Arc::new(RemoteDriver::process(info.manifest.kind, move || info.command())),
                }
            });
            next.insert(info.manifest.kind, loaded);
        }
        // What is left in `drivers` is gone; so are its connections.
        let gone: Vec<DatabaseKind> = drivers.keys().copied().chain(replaced).collect();
        *drivers = next;
        self.connections
            .lock()
            .expect("connection table poisoned")
            .retain(|_, kind| !gone.contains(kind));
    }

    /// Whether a connection is open through the driver of `kind`.
    pub fn has_connections(&self, kind: DatabaseKind) -> bool {
        self.connections.lock().expect("connection table poisoned").values().any(|k| *k == kind)
    }

    /// A driver in this process (tests).
    pub fn register(&self, driver: Arc<dyn DatabaseDriver>) {
        let loaded = Loaded { fingerprint: String::new(), driver };
        self.drivers
            .write()
            .expect("driver table poisoned")
            .insert(loaded.driver.kind(), loaded);
    }

    pub fn kinds(&self) -> Vec<DatabaseKind> {
        let drivers = self.drivers.read().expect("driver table poisoned");
        let mut kinds: Vec<_> = drivers.keys().copied().collect();
        kinds.sort_by_key(|kind| format!("{kind:?}"));
        kinds
    }

    pub fn driver(&self, kind: DatabaseKind) -> Result<Arc<dyn DatabaseDriver>, DatabaseError> {
        self.drivers
            .read()
            .expect("driver table poisoned")
            .get(&kind)
            .map(|loaded| loaded.driver.clone())
            .ok_or_else(|| DatabaseError::Unsupported {
                kind,
                operation: "没有安装或启用这种数据库的驱动（设置 → 驱动）".to_owned(),
            })
    }

    fn driver_for(
        &self,
        connection: &ConnectionId,
    ) -> Result<Arc<dyn DatabaseDriver>, DatabaseError> {
        let kind = self
            .connections
            .lock()
            .expect("connection table poisoned")
            .get(connection)
            .copied()
            .ok_or_else(|| DatabaseError::UnknownConnection {
                connection: connection.clone(),
            })?;
        self.driver(kind)
    }

    pub fn connect(
        &self,
        config: ConnectionConfig,
        secret: Option<Secret>,
    ) -> Result<ConnectionSummary, DatabaseError> {
        let driver = self.driver(config.kind())?;
        let summary = block_on(driver.connect(config, secret))?;
        self.connections
            .lock()
            .expect("connection table poisoned")
            .insert(summary.id.clone(), summary.kind);
        Ok(summary)
    }

    pub fn test_connection(
        &self,
        config: ConnectionConfig,
        secret: Option<Secret>,
    ) -> Result<ConnectionSummary, DatabaseError> {
        block_on(self.driver(config.kind())?.test_connection(config, secret))
    }

    pub fn disconnect(&self, connection: &ConnectionId) -> Result<(), DatabaseError> {
        block_on(self.driver_for(connection)?.disconnect(connection))?;
        self.connections
            .lock()
            .expect("connection table poisoned")
            .remove(connection);
        Ok(())
    }

    pub fn list_schemas(
        &self,
        connection: &ConnectionId,
    ) -> Result<Vec<SchemaInfo>, DatabaseError> {
        block_on(self.driver_for(connection)?.list_schemas(connection))
    }

    pub fn list_tables(
        &self,
        connection: &ConnectionId,
        schema: &str,
    ) -> Result<Vec<TableInfo>, DatabaseError> {
        block_on(self.driver_for(connection)?.list_tables(connection, schema))
    }

    pub fn list_views(
        &self,
        connection: &ConnectionId,
        schema: &str,
    ) -> Result<Vec<TableInfo>, DatabaseError> {
        block_on(self.driver_for(connection)?.list_views(connection, schema))
    }

    pub fn describe_table(
        &self,
        connection: &ConnectionId,
        schema: &str,
        table: &str,
    ) -> Result<TableDescription, DatabaseError> {
        block_on(
            self.driver_for(connection)?
                .describe_table(connection, schema, table),
        )
    }

    pub fn describe_details(
        &self,
        connection: &ConnectionId,
        schema: &str,
        table: &str,
    ) -> Result<TableDetails, DatabaseError> {
        block_on(self.driver_for(connection)?.describe_details(connection, schema, table))
    }

    pub fn object_ddl(&self, connection: &ConnectionId, schema: &str, name: &str) -> Result<String, DatabaseError> {
        block_on(self.driver_for(connection)?.object_ddl(connection, schema, name))
    }

    pub fn list_objects(&self, connection: &ConnectionId, schema: &str) -> Result<Vec<docklet_driver_api::SchemaObject>, DatabaseError> {
        block_on(self.driver_for(connection)?.list_objects(connection, schema))
    }

    pub fn export_ddl(
        &self,
        connection: &ConnectionId,
        schema: &str,
        kind: &str,
        name: &str,
    ) -> Result<docklet_driver_api::ExportedDdl, DatabaseError> {
        block_on(self.driver_for(connection)?.export_ddl(connection, schema, kind, name))
    }

    pub fn execute_query(
        &self,
        connection: &ConnectionId,
        request: QueryRequest,
    ) -> Result<QueryResult, DatabaseError> {
        block_on(
            self.driver_for(connection)?
                .execute_query(connection, request),
        )
    }

    pub fn set_auto_commit(&self, connection: &ConnectionId, on: bool) -> Result<(), DatabaseError> {
        block_on(self.driver_for(connection)?.set_auto_commit(connection, on))
    }

    pub fn commit(&self, connection: &ConnectionId) -> Result<(), DatabaseError> {
        block_on(self.driver_for(connection)?.commit(connection))
    }

    pub fn rollback(&self, connection: &ConnectionId) -> Result<(), DatabaseError> {
        block_on(self.driver_for(connection)?.rollback(connection))
    }

    pub fn cancel_query(
        &self,
        connection: &ConnectionId,
        query: &QueryId,
    ) -> Result<(), DatabaseError> {
        block_on(self.driver_for(connection)?.cancel_query(connection, query))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_connection_is_rejected_before_reaching_a_driver() {
        let registry = DriverRegistry::new();
        let id = ConnectionId("nope".into());
        assert_eq!(
            registry.list_schemas(&id),
            Err(DatabaseError::UnknownConnection { connection: id })
        );
    }

    fn oracle(version: &str) -> DriverInfo {
        let manifest = serde_json::from_value(serde_json::json!({
            "id": "oracle", "kind": "oracle", "name": "Oracle", "version": version,
            "apiVersion": docklet_driver_api::API_VERSION, "executable": "run"
        }))
        .unwrap();
        DriverInfo { manifest, dir: "/drivers/oracle".into(), enabled: true, status: Status::Ready, values: Default::default() }
    }

    #[test]
    fn an_updated_driver_drops_the_old_processs_connections() {
        let registry = DriverRegistry::new();
        registry.load(&[oracle("0.1.1")]);
        let id = ConnectionId("oracle-1".into());
        registry.connections.lock().unwrap().insert(id.clone(), DatabaseKind::Oracle);
        // The same driver again: kept, with its connections.
        registry.load(&[oracle("0.1.1")]);
        assert!(registry.has_connections(DatabaseKind::Oracle));
        // A new version is a new process, which never opened `id`.
        registry.load(&[oracle("0.1.2")]);
        assert!(!registry.has_connections(DatabaseKind::Oracle));
        assert_eq!(registry.list_schemas(&id), Err(DatabaseError::UnknownConnection { connection: id }));
    }

    #[test]
    fn missing_driver_is_reported_unsupported() {
        let registry = DriverRegistry::new();
        let config = ConnectionConfig::Sqlite {
            path: "/tmp/x.db".into(),
            read_only: true,
        };
        assert!(matches!(
            registry.connect(config, None),
            Err(DatabaseError::Unsupported {
                kind: DatabaseKind::Sqlite,
                ..
            })
        ));
    }
}
