Pod::Spec.new do |s|
  s.name = 'AnteLink'
  s.version = '0.1.0'
  s.summary = 'Ante direct QUIC connection'
  s.description = s.summary
  s.license = { :type => 'MIT' }
  s.author = 'Ante'
  s.homepage = 'https://antigma.clnk.dev/'
  s.platforms = { :ios => '16.4' }
  # Autolinked local Expo module. No remote pod source is needed.
  s.source = { :git => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
  resources = { 'AnteTranscriptAssets' => ['Resources/transcript-artwork.json'] }
  s.vendored_frameworks = 'AnteLinkCore.xcframework'
  s.resource_bundles = resources
  s.frameworks = 'Security', 'SystemConfiguration', 'UIKit', 'CoreText'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
