// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "PuppetryCore",
    products: [
        .library(name: "PuppetryCore", targets: ["PuppetryCore"])
    ],
    targets: [
        .target(name: "PuppetryCore"),
        .testTarget(name: "PuppetryCoreTests", dependencies: ["PuppetryCore"])
    ]
)
