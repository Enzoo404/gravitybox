import Cocoa
#if canImport(GravityBoxCore)
import GravityBoxCore
#endif

#if !NATIVE_UI_TEST
@main struct GravityBoxMain {
    static func main() {
        GravityBoxEntrypoint.run()
    }
}
#endif
