import { useEffect } from 'react';
import { ActivityIndicator, Alert, View } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { StatusBar } from 'expo-status-bar';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import LoginScreen from './screens/auth/LoginScreen';
import QrScanScreen from './screens/qr-scan/QrScanScreen';
import CountScreen from './screens/count/CountScreen';
import StocktakeScreen from './screens/stocktake/StocktakeScreen';
import RequestsScreen from './screens/requests/RequestsScreen';
import AccountScreen from './screens/account/AccountScreen';
import { fetchNewerShippedVersion, isSessionInvalidated, useSession, useSessionHydrated, wakeBackend } from './api';
import { ThemeProvider, useThemeColors } from './theme-context';

const RootStack = createNativeStackNavigator();
const WorkTabs = createBottomTabNavigator();

// Tab-bar icons (brand-green tinted, same palette as the customer app).
function tabIcon(name, { color, size }) {
  return <MaterialCommunityIcons name={name} size={size - 2} color={color} />;
}

// One tab per MODULE — each workflow is its own screen, never merged:
//   Scan Tag  — QR/barcode camera (location stock inline, product count card)
//   Label Scan — merged into the QR tag scanner (OCR retired)
//   Count     — searchable inventory, no camera
//   Stocktake — walk a shelf end to end, submitted in one batch
//   Requests  — my pending/approved/rejected adjustments
//   Account   — shift identity, dark mode, logout
function WorkTabsNavigator() {
  const { colors } = useThemeColors();
  const { username } = useSession();
  return (
    <WorkTabs.Navigator
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.brandPrimary,
        tabBarInactiveTintColor: colors.textSecondary,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: 'rgba(0,0,0,0.06)' },
      }}
    >
      <WorkTabs.Screen
        name="QrScanTab"
        component={QrScanScreen}
        options={{
          tabBarLabel: 'Scan Tag',
          tabBarIcon: (p) => tabIcon('qrcode-scan', p),
          // Shift badge: who is on duty — the first thing a supervisor
          // glances at when picking up the device.
          tabBarBadge: username ? String(username).slice(0, 8) : undefined,
          tabBarBadgeStyle: { backgroundColor: colors.brandPrimary, color: '#fff', fontSize: 10 },
        }}
      />
      <WorkTabs.Screen
        name="CountTab"
        component={CountScreen}
        options={{ tabBarLabel: 'Count', tabBarIcon: (p) => tabIcon('clipboard-list-outline', p) }}
      />
      {/* Shelf-first walk, for counting a whole shelf from the shelf itself.
          Count stays alongside it: that one is PRODUCT-first (you know the
          name, you want the number recorded), this one is SHELF-first (you can
          see the rows, you do not know what they are called). */}
      <WorkTabs.Screen
        name="StocktakeTab"
        component={StocktakeScreen}
        options={{ tabBarLabel: 'Stocktake', tabBarIcon: (p) => tabIcon('clipboard-check-outline', p) }}
      />
      <WorkTabs.Screen
        name="RequestsTab"
        component={RequestsScreen}
        options={{ tabBarLabel: 'Requests', tabBarIcon: (p) => tabIcon('clock-check-outline', p) }}
      />
      <WorkTabs.Screen
        name="AccountTab"
        component={AccountScreen}
        options={{ tabBarLabel: 'Account', tabBarIcon: (p) => tabIcon('account-circle-outline', p) }}
      />
    </WorkTabs.Navigator>
  );
}

function AppShell() {
  const { colors, dark } = useThemeColors();
  // Session restore (AsyncStorage) must finish before the gate renders,
  // otherwise a slow read flashes the Login screen over a valid session.
  const hydrated = useSessionHydrated();
  const { isLoggedIn } = useSession();
  // Server-side proof that a restored session is dead (expired between
  // shifts, or its revocation record was lost on a Render redeploy): drop
  // the stale token and return to Login instead of failing everywhere.
  const invalidated = isSessionInvalidated();

  // Warm the Render instance at launch (fire-and-forget) so the first real
  // request of a shift doesn't die to a 30-60s cold start.
  useEffect(() => {
    wakeBackend();
  }, []);

  // One notice when a newer staff build has shipped, so a release needs no
  // message to the warehouse team. Root shell, so the effect lives for the
  // app's lifetime.
  useEffect(() => {
    fetchNewerShippedVersion().then((latest) => {
      if (latest) {
        Alert.alert('Update available', `A newer staff app (v${latest}) is available. Ask for the new APK to update.`);
      }
    });
  }, []);

  if (!hydrated) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.background }}>
        <ActivityIndicator size="large" color={colors.brandPrimary} />
      </View>
    );
  }

  return (
    <NavigationContainer>
      <StatusBar style={dark ? 'light' : 'dark'} backgroundColor={colors.background} />
      <RootStack.Navigator>
        {!isLoggedIn || invalidated ? (
          // Auth-first: a staff tool has no guest mode. The login is
          // staff-exclusive (portal=staff enforced server-side AND
          // client-side).
          <RootStack.Screen name="Login" component={LoginScreen} options={{ headerShown: false }} />
        ) : (
          <RootStack.Screen
            name="Work"
            component={WorkTabsNavigator}
            options={{ headerShown: false }}
          />
        )}
      </RootStack.Navigator>
    </NavigationContainer>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AppShell />
    </ThemeProvider>
  );
}
