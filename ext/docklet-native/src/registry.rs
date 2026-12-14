//! Holds one driver per database kind and maps each open connection to its driver.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};

use docklet_driver_api::{
    ConnectionConfig, ConnectionId, ConnectionSummary, DatabaseDriver, DatabaseError, DatabaseKind,
    ExportedDdl, QueryId, QueryRequest, QueryResult, SchemaInfo, SchemaObject, Secret,
    TableDescription, TableDetails, TableInfo,
};
use docklet_driver_api::protocol::RemoteDriver;
use futures_executor::block_on;

use crate::drivers::{DriverInfo, Status};
use crate::tunnel;

struct Loaded {
    fingerprint: String,
    driver: Arc<dyn DatabaseDriver>,
}

pub struct DriverRegistry {
    drivers: RwLock<HashMap<DatabaseKind, Loaded>>,
    connections: Mutex<HashMap<ConnectionId, DatabaseKind>>,
}

macro_rules! delegate_conn {
    ($(pub fn $name:ident(&self, $conn:ident: &ConnectionId $(, $arg:ident: $ty:ty)*) -> Result<$ret:ty, DatabaseError>;)*) => {
        $(
            pub fn $name(&self, $conn: &ConnectionId $(, $arg: $ty)*) -> Result<$ret, DatabaseError> {
                block_on(self.driver_for($conn)?.$name($conn $(, $arg)*))
            }
        )*
    };
}

impl DriverRegistry {
    pub fn new() -> Self {
        Self {
            drivers: RwLock::new(HashMap::new()),
            connections: Mutex::new(HashMap::new()),
        }
    }

    pub fn load(&self, installed: &[DriverInfo]) {
        let mut drivers = self.drivers.write().expect("driver table poisoned");
        let mut next = HashMap::new();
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
        let gone: Vec<DatabaseKind> = drivers.keys().copied().chain(replaced).collect();
        *drivers = next;
        let mut dropped_ids = Vec::new();
        self.connections
            .lock()
            .expect("connection table poisoned")
            .retain(|id, kind| {
                if gone.contains(kind) {
                    dropped_ids.push(id.clone());
                    false
                } else {
                    true
                }
            });
        // Detach any SSH tunnels owned by dropped driver connections.
        for id in &dropped_ids {
            tunnel::detach(id);
        }
    }

    /// Drops the loaded driver process for `kind` and detaches its open connections/tunnels
    /// so executables can be safely replaced or removed on Windows.
    pub fn unload_kind(&self, kind: DatabaseKind) {
        let removed = {
            self.drivers
                .write()
                .expect("driver table poisoned")
                .remove(&kind)
        };
        drop(removed);
        let mut dropped_ids = Vec::new();
        self.connections
            .lock()
            .expect("connection table poisoned")
            .retain(|id, k| {
                if *k == kind {
                    dropped_ids.push(id.clone());
                    false
                } else {
                    true
                }
            });
        for id in &dropped_ids {
            tunnel::detach(id);
        }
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

    fn driver_for(&self, connection: &ConnectionId) -> Result<Arc<dyn DatabaseDriver>, DatabaseError> {
        let kind = self
            .connections
            .lock()
            .expect("connection table poisoned")
            .get(connection)
            .copied()
            .ok_or_else(|| DatabaseError::UnknownConnection { connection: connection.clone() })?;
        self.driver(kind)
    }

    pub fn connect(&self, config: ConnectionConfig, secret: Option<Secret>) -> Result<ConnectionSummary, DatabaseError> {
        let driver = self.driver(config.kind())?;
        let summary = block_on(driver.connect(config, secret))?;
        self.connections
            .lock()
            .expect("connection table poisoned")
            .insert(summary.id.clone(), summary.kind);
        Ok(summary)
    }

    pub fn test_connection(&self, config: ConnectionConfig, secret: Option<Secret>) -> Result<ConnectionSummary, DatabaseError> {
        block_on(self.driver(config.kind())?.test_connection(config, secret))
    }

    pub fn disconnect(&self, connection: &ConnectionId) -> Result<(), DatabaseError> {
        let res = self.driver_for(connection).and_then(|d| block_on(d.disconnect(connection)));
        self.connections.lock().expect("connection table poisoned").remove(connection);
        res
    }

    delegate_conn! {
        pub fn list_schemas(&self, connection: &ConnectionId) -> Result<Vec<SchemaInfo>, DatabaseError>;
        pub fn list_tables(&self, connection: &ConnectionId, schema: &str) -> Result<Vec<TableInfo>, DatabaseError>;
        pub fn list_views(&self, connection: &ConnectionId, schema: &str) -> Result<Vec<TableInfo>, DatabaseError>;
        pub fn describe_table(&self, connection: &ConnectionId, schema: &str, table: &str) -> Result<TableDescription, DatabaseError>;
        pub fn describe_details(&self, connection: &ConnectionId, schema: &str, table: &str) -> Result<TableDetails, DatabaseError>;
        pub fn object_ddl(&self, connection: &ConnectionId, schema: &str, name: &str) -> Result<String, DatabaseError>;
        pub fn list_objects(&self, connection: &ConnectionId, schema: &str) -> Result<Vec<SchemaObject>, DatabaseError>;
        pub fn export_ddl(&self, connection: &ConnectionId, schema: &str, kind: &str, name: &str) -> Result<ExportedDdl, DatabaseError>;
        pub fn execute_query(&self, connection: &ConnectionId, request: QueryRequest) -> Result<QueryResult, DatabaseError>;
        pub fn set_auto_commit(&self, connection: &ConnectionId, on: bool) -> Result<(), DatabaseError>;
        pub fn commit(&self, connection: &ConnectionId) -> Result<(), DatabaseError>;
        pub fn rollback(&self, connection: &ConnectionId) -> Result<(), DatabaseError>;
        pub fn cancel_query(&self, connection: &ConnectionId, query: &QueryId) -> Result<(), DatabaseError>;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_connection_is_rejected_before_reaching_a_driver() {
        let registry = DriverRegistry::new();
        let id = ConnectionId("nope".into());
        assert_eq!(registry.list_schemas(&id), Err(DatabaseError::UnknownConnection { connection: id }));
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
        registry.load(&[oracle("0.1.1")]);
        assert!(registry.connections.lock().unwrap().contains_key(&id));
        registry.load(&[oracle("0.1.2")]);
        assert!(!registry.connections.lock().unwrap().contains_key(&id));
        assert_eq!(registry.list_schemas(&id), Err(DatabaseError::UnknownConnection { connection: id }));
    }

    #[test]
    fn missing_driver_is_reported_unsupported() {
        let registry = DriverRegistry::new();
        let config = ConnectionConfig::Sqlite { path: "/tmp/x.db".into(), read_only: true };
        assert!(matches!(
            registry.connect(config, None),
            Err(DatabaseError::Unsupported { kind: DatabaseKind::Sqlite, .. })
        ));
    }

    #[test]
    fn disconnect_removes_connection_even_when_driver_errors() {
        let registry = DriverRegistry::new();
        registry.load(&[oracle("0.1.1")]);
        let id = ConnectionId("oracle-err".into());
        registry.connections.lock().unwrap().insert(id.clone(), DatabaseKind::Oracle);
        // `/drivers/oracle/run` does not exist so RemoteDriver::disconnect returns Err,
        // yet the stale connection entry must still be removed from `connections`.
        assert!(registry.disconnect(&id).is_err());
        assert!(!registry.connections.lock().unwrap().contains_key(&id));
    }

    #[test]
    fn unload_kind_drops_driver_and_its_connections() {
        let registry = DriverRegistry::new();
        registry.load(&[oracle("0.1.1")]);
        let id = ConnectionId("oracle-1".into());
        registry.connections.lock().unwrap().insert(id.clone(), DatabaseKind::Oracle);
        assert_eq!(registry.kinds(), vec![DatabaseKind::Oracle]);

        registry.unload_kind(DatabaseKind::Oracle);
        assert!(registry.kinds().is_empty());
        assert!(!registry.connections.lock().unwrap().contains_key(&id));
    }
}
