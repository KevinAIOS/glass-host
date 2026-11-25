package local.aios.glass.audio

import org.junit.Assert.*
import org.junit.Test

class X3RoutePolicyTest {
    private val target = "A0:6B:4A:38:FF:33"
    @Test fun anonymousScoRequiresExplicitUniqueBondedHfpIdentity() {
        for (address in listOf("", "00:00", "00:00:00:00:00:00")) {
            assertTrue(X3RoutePolicy.accepts(target,address,7,true,true))
            assertFalse(X3RoutePolicy.accepts(target,address,7,true,false))
        }
    }
    @Test fun rejectsOtherWearablePhoneAndWrongDirection() {
        assertFalse(X3RoutePolicy.accepts(target,"A0:6B:4A:38:FF:34",7,true,true))
        assertFalse(X3RoutePolicy.accepts(target,target,15,true,true))
        assertFalse(X3RoutePolicy.accepts(target,target,2,true,true))
        assertFalse(X3RoutePolicy.accepts(target,target,8,true,true))
        assertFalse(X3RoutePolicy.accepts(target,target,7,false,true))
        assertTrue(X3RoutePolicy.accepts(target,target.lowercase(),7,true,true))
    }
    @Test fun malformedOrAnonymousConfigurationNeverAuthorizesInput() {
        for(address in listOf(null,"","00:00:00:00:00:00","X3 Pro","XX:XX:XX:XX:FF:33")) assertFalse(X3RoutePolicy.valid(address))
    }
}
